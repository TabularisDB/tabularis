import {describe, it, expect} from 'vitest';
import {buildConnectionUrl, type ConnectionUrlSource} from '@/utils/connectionUrl';
import {parseConnectionString, type ConnectionStringDriver} from '@/utils/connectionStringParser';
import {sanitizeLocalFilePath} from '@/utils/fsPath';
import type {DriverCapabilities, SslModesDeclaration} from '@/types/plugins';

function capabilities(overrides: Partial<DriverCapabilities>): DriverCapabilities {
    return {
        schemas: false,
        views: true,
        routines: true,
        file_based: false,
        folder_based: false,
        connection_string: true,
        identifier_quote: '"',
        alter_primary_key: true,
        ...overrides,
    };
}

const POSTGRES: ConnectionStringDriver = {
    id: 'postgres',
    capabilities: capabilities({
        schemas: true,
        connection_string_example: 'postgres://user:pass@localhost:5432/db',
    }),
};
const MYSQL: ConnectionStringDriver = {
    id: 'mysql',
    capabilities: capabilities({
        identifier_quote: '`',
        connection_string_example: 'mysql://user:pass@localhost:3306/db',
        unix_socket: true,
    }),
};
const SQLITE: ConnectionStringDriver = {
    id: 'sqlite',
    capabilities: capabilities({file_based: true, connection_string: false}),
};
// A plugin speaking the PostgreSQL protocol under its own id.
const PG_PLUGIN: ConnectionStringDriver = {
    id: 'postgres-plugin',
    capabilities: capabilities({
        schemas: true,
        sql_dialect: 'postgres',
        connection_string_example: 'postgresql://user:pass@localhost:5432/db',
    }),
};
// A plugin with its own scheme, whose TLS parameter the importer does not know.
const CLICKHOUSE: ConnectionStringDriver = {
    id: 'clickhouse',
    capabilities: capabilities({
        identifier_quote: '`',
        connection_string_example: 'clickhouse://default@localhost:9000/default',
    }),
};
const HTTPS_MODES: SslModesDeclaration = {
    modes: ['disable', 'require'],
    default: 'disable',
    url_params: [
        {names: ['sslmode']},
        {
            names: ['secure', 'ssl'],
            values: {true: 'require', '1': 'require', false: 'disable', '0': 'disable'},
        },
    ],
    url_export: {name: 'secure', values: {disable: 'false', require: 'true'}},
};
const CLICKHOUSE_TLS: ConnectionStringDriver = {
    id: 'clickhouse-tls',
    capabilities: capabilities({
        identifier_quote: '`',
        supports_ssl: true,
        ssl_modes: HTTPS_MODES,
    }),
};
const OLAP: ConnectionStringDriver = {
    id: 'olap-http',
    capabilities: capabilities({
        connection_string_example: 'olap://default@localhost:8123/default',
        supports_ssl: true,
        ssl_modes: HTTPS_MODES,
    }),
};
const ENCODED_TLS_PARAM: ConnectionStringDriver = {
    id: 'exportqa',
    capabilities: capabilities({
        supports_ssl: true,
        ssl_modes: {
            modes: ['disable', 'require'],
            default: 'disable',
            url_params: [{names: ['ssl+mode']}],
            url_export: {name: 'ssl+mode'},
        },
    }),
};
// A plugin that takes the raw URI verbatim.
const MONGODB: ConnectionStringDriver = {
    id: 'mongodb',
    capabilities: capabilities({
        connection_string_example: 'mongodb://user:pass@localhost:27017/db',
        connection_uri: true,
        connection_uri_schemes: ['mongodb+srv'],
    }),
};
// A plugin that opts out of connection strings and declares no example.
const NO_URL: ConnectionStringDriver = {
    id: 'oracle',
    capabilities: capabilities({connection_string: false}),
};

const DRIVERS: ConnectionStringDriver[] = [
    CLICKHOUSE,
    CLICKHOUSE_TLS,
    ENCODED_TLS_PARAM,
    MONGODB,
    MYSQL,
    NO_URL,
    OLAP,
    POSTGRES,
    PG_PLUGIN,
    SQLITE,
];

function params(overrides: Partial<ConnectionUrlSource>): ConnectionUrlSource {
    return {driver: 'postgres', database: 'app', ...overrides};
}

function build(overrides: Partial<ConnectionUrlSource>): string {
    const result = buildConnectionUrl(params(overrides), DRIVERS);
    if (!result.success) throw new Error(`unexpected failure: ${result.reason}`);
    return result.url;
}

describe('connectionUrl', () => {
    describe('buildConnectionUrl', () => {
        it('should build a PostgreSQL URL with port and SSL mode', () => {
            expect(
                build({
                    host: 'db.example.com',
                    port: 5432,
                    username: 'alice',
                    ssl_mode: 'require',
                }),
            ).toBe('postgres://alice@db.example.com:5432/app?sslmode=require');
        });

        it('should never write the password', () => {
            const url = build({
                host: 'db.example.com',
                username: 'alice',
                password: 's3cr3t:@/pass',
            });
            expect(url).toBe('postgres://alice@db.example.com/app');
            expect(url).not.toContain('s3cr3t');
        });

        it('should percent-encode user names, database names and parameters', () => {
            const url = build({
                driver: 'mysql',
                host: 'localhost',
                username: 'svc@team:ops/1 %',
                database: 'my db/é#?',
                unix_socket_path: '/var/run/my sql.sock',
            });
            expect(url).toBe(
                'mysql://svc%40team%3Aops%2F1%20%25@localhost/my%20db%2F%C3%A9%23%3F?socket=%2Fvar%2Frun%2Fmy%20sql.sock',
            );
        });

        it('should write MySQL TLS modes as ssl-mode in upper case', () => {
            expect(build({driver: 'mysql', host: 'h', ssl_mode: 'verify_identity'})).toBe(
                'mysql://h/app?ssl-mode=VERIFY_IDENTITY',
            );
        });

        it.each([
            ['disable', 'DISABLED'],
            ['prefer', 'PREFERRED'],
            ['require', 'REQUIRED'],
            ['verify-ca', 'VERIFY_CA'],
            ['verify-full', 'VERIFY_IDENTITY'],
            ['verify-identity', 'VERIFY_IDENTITY'],
        ])(
            'should keep the libpq spelling %s stored on a MySQL connection as ssl-mode=%s',
            (stored, written) => {
                const url = build({driver: 'mysql', host: 'h', database: 'd', ssl_mode: stored});
                expect(url).toBe(`mysql://h/d?ssl-mode=${written}`);
                const parsed = parseConnectionString(url, DRIVERS);
                expect(parsed.success && parsed.params.ssl_mode).toBe(written.toLowerCase());
            },
        );

        it('should write the TLS parameter a plugin declares', () => {
            expect(
                build({driver: 'clickhouse-tls', host: 'h', port: 8443, ssl_mode: 'require'}),
            ).toBe('clickhouse-tls://h:8443/app?secure=true');
            expect(build({driver: 'olap-http', host: 'h', ssl_mode: 'disable'})).toBe(
                'olap://h/app?secure=false',
            );
            expect(build({driver: 'olap-http', host: 'h', ssl_mode: 'verify-full'})).toBe(
                'olap://h/app',
            );
            expect(build({driver: 'olap-http', host: 'h'})).toBe('olap://h/app');
        });

        it('should drop an SSL mode the protocol does not define', () => {
            expect(build({host: 'h', ssl_mode: 'required'})).toBe('postgres://h/app');
        });

        it('should bracket an IPv6 host', () => {
            expect(build({host: '::1', port: 5433})).toBe('postgres://[::1]:5433/app');
            expect(build({host: '[fe80::1]'})).toBe('postgres://[fe80::1]/app');
        });

        it('should write the zone id of an IPv6 host as %25', () => {
            expect(build({host: 'fe80::1%eth0', port: 5432, database: 'd'})).toBe(
                'postgres://[fe80::1%25eth0]:5432/d',
            );
            expect(build({host: '[fe80::1%25eth0]', database: 'd'})).toBe(
                'postgres://[fe80::1%25eth0]/d',
            );
        });

        it('should default an empty host to localhost and omit unset parts', () => {
            expect(build({host: '  ', database: ''})).toBe('postgres://localhost');
        });

        it('should name the first selected database of a multi-database connection', () => {
            expect(build({driver: 'mysql', host: 'h', database: ['sales', 'hr']})).toBe(
                'mysql://h/sales',
            );
        });

        it('should fall back to the default database when none is selected', () => {
            expect(build({host: 'h', database: [], default_database: 'ns/db'})).toBe(
                'postgres://h/ns%2Fdb',
            );
            expect(build({host: 'h', database: '', default_database: 'main'})).toBe(
                'postgres://h/main',
            );
            expect(build({host: 'h', database: ''})).toBe('postgres://h');
        });

        it('should ignore a socket path for drivers without Unix socket support', () => {
            expect(build({host: 'h', unix_socket_path: '/tmp/.s.PGSQL.5432'})).toBe(
                'postgres://h/app',
            );
        });

        it('should build a file URL for a local driver', () => {
            expect(build({driver: 'sqlite', database: '/home/me/my data.db'})).toBe(
                'sqlite:////home/me/my%20data.db',
            );
            expect(build({driver: 'sqlite', database: 'C:\\data\\app.db'})).toBe(
                'sqlite:///C%3A%5Cdata%5Capp.db',
            );
        });

        it('should refuse a local driver without a path', () => {
            expect(buildConnectionUrl(params({driver: 'sqlite', database: ''}), DRIVERS)).toEqual({
                success: false,
                reason: 'missing_path',
            });
        });

        it('should use the scheme of a plugin driver that declares an example', () => {
            expect(build({driver: 'postgres-plugin', host: 'h', ssl_mode: 'verify-full'})).toBe(
                'postgresql://h/app?sslmode=verify-full',
            );
            expect(build({driver: 'clickhouse', host: 'h', port: 9000, ssl_mode: 'require'})).toBe(
                'clickhouse://h:9000/app',
            );
        });

        it('should refuse drivers without a known protocol', () => {
            expect(buildConnectionUrl(params({driver: 'oracle', host: 'h'}), DRIVERS)).toEqual({
                success: false,
                reason: 'unsupported_driver',
            });
            expect(buildConnectionUrl(params({driver: 'unknown', host: 'h'}), DRIVERS)).toEqual({
                success: false,
                reason: 'unsupported_driver',
            });
        });

        it('should refuse drivers that take their own URI verbatim', () => {
            expect(buildConnectionUrl(params({driver: 'mongodb', host: 'h'}), DRIVERS)).toEqual({
                success: false,
                reason: 'unsupported_driver',
            });
        });

        it('should fall back to the built-in drivers when none are given', () => {
            expect(buildConnectionUrl(params({driver: 'mysql', host: 'h', port: 3306}))).toEqual({
                success: true,
                url: 'mysql://h:3306/app',
            });
        });

        it.each([
            ['ssh', {ssh_enabled: true, ssh_connection_id: 'bastion'}],
            ['k8s', {k8s_enabled: true, k8s_connection_id: 'cluster'}],
            ['ssm', {ssm_enabled: true, ssm_target: 'i-0123456789abcdef0'}],
        ] as const)(
            'should keep the database target and report the %s tunnel',
            (tunnel, tunnelParams) => {
                const result = buildConnectionUrl(
                    params({host: '10.0.0.5', port: 5432, username: 'app', ...tunnelParams}),
                    DRIVERS,
                );
                expect(result).toEqual({
                    success: true,
                    url: 'postgres://app@10.0.0.5:5432/app',
                    tunnel,
                });
            },
        );

        it('should report no tunnel for a direct connection', () => {
            const result = buildConnectionUrl(params({host: 'h', ssh_enabled: false}), DRIVERS);
            expect(result.success && result.tunnel).toBeUndefined();
        });
    });

    describe('a deprecated built-in next to the plugin replacing it', () => {
        // Mirrors the app: the bundled `postgresql` plugin declares a
        // `postgres://` example and takes that scheme on import.
        const PG_REPLACEMENT: ConnectionStringDriver = {
            id: 'postgresql',
            capabilities: capabilities({
                schemas: true,
                sql_dialect: 'postgres',
                connection_string_example: 'postgres://user:pass@localhost:5432/db',
            }),
        };
        const WITH_REPLACEMENT = [MYSQL, POSTGRES, PG_REPLACEMENT, SQLITE];

        it('should still copy a URL for the built-in driver', () => {
            const saved = {
                driver: 'postgres',
                host: 'db.example.com',
                port: 5432,
                username: 'report@team',
                database: 'sales db',
                ssl_mode: 'require',
            };
            const result = buildConnectionUrl(saved, WITH_REPLACEMENT);
            expect(result).toEqual({
                success: true,
                url: 'postgres://report%40team@db.example.com:5432/sales%20db?sslmode=require',
            });
            if (!result.success) return;
            const parsed = parseConnectionString(result.url, WITH_REPLACEMENT);
            expect(parsed.success && parsed.params).toMatchObject({
                host: saved.host,
                port: saved.port,
                username: saved.username,
                database: saved.database,
                ssl_mode: saved.ssl_mode,
            });
        });
    });

    // Copied URLs other clients accept, but Tabularis' own import refuses.
    describe('URLs the import cannot read back', () => {
        it.each<[string, Partial<ConnectionUrlSource>, string, string]>([
            [
                'a PostgreSQL connection set to all databases',
                {host: 'localhost', database: ''},
                'postgres://localhost',
                'Database name is required in connection string',
            ],
            [
                'an IPv6 host with a zone id',
                {host: 'fe80::1%eth0', database: 'd'},
                'postgres://[fe80::1%25eth0]/d',
                'Invalid connection string format',
            ],
        ])('should copy %s and fail on import', (_name, saved, url, error) => {
            expect(build(saved)).toBe(url);
            expect(parseConnectionString(url, DRIVERS)).toEqual({success: false, error});
        });
    });

    describe('names with leading or trailing spaces', () => {
        it.each<[string, Partial<ConnectionUrlSource>, string]>([
            [
                'PostgreSQL user and database',
                {driver: 'postgres', host: 'h', username: ' alice ', database: ' sales '},
                'postgres://%20alice%20@h/%20sales%20',
            ],
            [
                'MySQL selected database',
                {driver: 'mysql', host: 'h', username: 'bob ', database: [' hr ', 'ops']},
                'mysql://bob%20@h/%20hr%20',
            ],
            [
                'default database',
                {driver: 'postgres', host: 'h', database: '', default_database: ' ns/db'},
                'postgres://h/%20ns%2Fdb',
            ],
        ])(
            'should copy the %s with its spaces and import it back unchanged',
            (_name, saved, url) => {
                const result = buildConnectionUrl(params(saved), DRIVERS);
                expect(result).toEqual({success: true, url});

                const parsed = parseConnectionString(url, DRIVERS);
                expect(parsed.success).toBe(true);
                if (!parsed.success) return;
                const database = Array.isArray(saved.database)
                    ? saved.database[0]
                    : saved.database || saved.default_database;
                expect(parsed.params.username).toBe(saved.username);
                expect(parsed.params.database).toBe(database);
            },
        );

        it.each([
            [' /home/me/a b.db', 'sqlite:////home/me/a%20b.db', '/home/me/a b.db'],
            ['"/tmp/x y.db"', 'sqlite:////tmp/x%20y.db', '/tmp/x y.db'],
            ['file:///tmp/z%20z.db', 'sqlite:////tmp/z%20z.db', '/tmp/z z.db'],
            ['/data/a#1 %b.db', 'sqlite:////data/a%231%20%25b.db', '/data/a#1 %b.db'],
        ])(
            'should copy the SQLite path %j as the file the app opens and import it back to it',
            (saved, url, opened) => {
                const result = buildConnectionUrl(
                    params({driver: 'sqlite', database: saved}),
                    DRIVERS,
                );
                expect(result).toEqual({success: true, url});
                const parsed = parseConnectionString(url, DRIVERS);
                expect(parsed.success && parsed.params.database).toBe(opened);
                expect(sanitizeLocalFilePath(saved)).toBe(opened);
            },
        );

        it('should leave out a user name or database that is only spaces', () => {
            expect(build({host: 'h', username: '   ', database: '  '})).toBe('postgres://h');
            expect(build({host: 'h', database: [' '], default_database: 'main'})).toBe(
                'postgres://h/main',
            );
        });
    });

    describe('round trip through parseConnectionString', () => {
        it.each<[string, Partial<ConnectionUrlSource>]>([
            [
                'PostgreSQL',
                {
                    driver: 'postgres',
                    host: 'db.example.com',
                    port: 5432,
                    username: 'alice',
                    database: 'sales',
                    ssl_mode: 'verify-ca',
                },
            ],
            [
                'MySQL with reserved characters',
                {
                    driver: 'mysql',
                    host: 'mysql.internal',
                    port: 3307,
                    username: 'svc@team:ops/1 %',
                    database: 'my db/é#?&=',
                    ssl_mode: 'verify_ca',
                },
            ],
            [
                'MySQL over a Unix socket',
                {
                    driver: 'mysql',
                    host: 'localhost',
                    username: 'root',
                    database: 'app',
                    unix_socket_path: '/var/run/mysqld/mysqld.sock',
                },
            ],
            [
                'IPv6 host',
                {driver: 'postgres', host: '2001:db8::5', port: 6432, username: 'u', database: 'd'},
            ],
            [
                'plugin driver with its own id',
                {
                    driver: 'postgres-plugin',
                    host: 'h',
                    port: 26257,
                    username: 'root',
                    database: 'defaultdb',
                    ssl_mode: 'require',
                },
            ],
            [
                'plugin driver with its own scheme',
                {driver: 'clickhouse', host: 'ch', port: 9000, username: 'default', database: 'x'},
            ],
            ...(['disable', 'require'] as const).flatMap(
                (ssl_mode): Array<[string, Partial<ConnectionUrlSource>]> => [
                    [
                        `ClickHouse with ssl_mode ${ssl_mode}`,
                        {
                            driver: 'clickhouse-tls',
                            host: 'analytics.example',
                            port: 8443,
                            username: 'default',
                            database: 'default',
                            ssl_mode,
                        },
                    ],
                    [
                        `a plugin with another id and ssl_mode ${ssl_mode}`,
                        {driver: 'olap-http', host: 'o', database: 'd', ssl_mode},
                    ],
                ],
            ),
        ])('should give back the same target for %s', (_name, saved) => {
            const result = buildConnectionUrl(params({...saved, password: 'pw'}), DRIVERS);
            expect(result.success).toBe(true);
            if (!result.success) return;

            const parsed = parseConnectionString(result.url, DRIVERS);
            expect(parsed.success).toBe(true);
            if (!parsed.success) return;
            expect(parsed.params.driver).toBe(saved.driver);
            expect(parsed.params.host).toBe(saved.host);
            expect(parsed.params.port).toBe(saved.port);
            expect(parsed.params.username).toBe(saved.username);
            expect(parsed.params.database).toBe(saved.database);
            expect(parsed.params.ssl_mode).toBe(saved.ssl_mode);
            expect(parsed.params.unix_socket_path).toBe(saved.unix_socket_path);
            expect(parsed.params.password).toBeUndefined();
        });

        it('should keep the TLS mode when the parameter name needs encoding', () => {
            const url = build({
                driver: 'exportqa',
                host: 'localhost',
                port: 9494,
                database: 'db',
                ssl_mode: 'require',
            });
            expect(url).toBe('exportqa://localhost:9494/db?ssl%2Bmode=require');
            const parsed = parseConnectionString(url, DRIVERS);
            expect(parsed.success && parsed.params.ssl_mode).toBe('require');
        });

        it.each([
            '/home/me/my data#1.db',
            'relative/app.sqlite',
            '../archive.db',
            './app.db',
            'data/../b.db',
            '/srv/db/./x/../archive.db',
        ])('should give back the same SQLite path for %s', (path) => {
            const result = buildConnectionUrl(params({driver: 'sqlite', database: path}), DRIVERS);
            expect(result.success).toBe(true);
            if (!result.success) return;
            const parsed = parseConnectionString(result.url, DRIVERS);
            expect(parsed.success && parsed.params).toEqual({driver: 'sqlite', database: path});
        });

        it.each(['..', '.', 'a..b'])(
            'should give back the same PostgreSQL database for %j',
            (database) => {
                const url = build({host: 'h', database});
                expect(url).toBe(`postgres://h/${database}`);
                const parsed = parseConnectionString(url, DRIVERS);
                expect(parsed.success && parsed.params.database).toBe(database);
            },
        );
    });
});
