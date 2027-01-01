import {describe, it, expect} from 'vitest';
import {
    parseConnectionString,
    toConnectionParams,
    looksLikeConnectionString,
    getSupportedConnectionStringProtocols,
    getConnectionStringProtocol,
    type ParsedConnectionString,
    type ConnectionStringDriver,
} from '@/utils/connectionStringParser';
import {POSTGRES_SSL_MODES} from '@/utils/sslMode';
import type {SslModesDeclaration} from '@/types/plugins';

function createRemoteDriver(id: string, example: string): ConnectionStringDriver {
    return {
        id,
        capabilities: {
            schemas: id === 'postgres',
            views: true,
            routines: true,
            file_based: false,
            folder_based: false,
            connection_string: true,
            connection_string_example: example,
            identifier_quote: id === 'mysql' ? '`' : '"',
            alter_primary_key: true,
        },
    };
}

// Mirrors the real builtin driver capabilities (postgres:// and mysql://
// examples) so alias coverage below exercises the alias expansion, not the
// example-derived protocol.
const CAPABILITY_DRIVERS: ConnectionStringDriver[] = [
    createRemoteDriver('postgres', 'postgres://user:pass@localhost:5432/db'),
    {
        ...createRemoteDriver('mysql', 'mysql://user:pass@localhost:3306/db'),
        capabilities: {
            ...createRemoteDriver('mysql', 'mysql://user:pass@localhost:3306/db').capabilities,
            unix_socket: true,
        },
    },
    {
        id: 'sqlite',
        capabilities: {
            schemas: false,
            views: true,
            routines: false,
            file_based: true,
            folder_based: false,
            connection_string: false,
            identifier_quote: '"',
            alter_primary_key: true,
        },
    },
];

// A plugin driver that takes the raw URI verbatim and registers an extra
// scheme, mirroring a MongoDB plugin that supports `mongodb+srv://`.
const URI_PASSTHROUGH_DRIVERS: ConnectionStringDriver[] = [
    ...CAPABILITY_DRIVERS,
    {
        id: 'mongodb',
        capabilities: {
            schemas: false,
            views: false,
            routines: false,
            file_based: false,
            folder_based: false,
            connection_string: true,
            connection_string_example: 'mongodb://user:pass@localhost:27017/db',
            connection_uri: true,
            connection_uri_schemes: ['mongodb+srv'],
            identifier_quote: '"',
            alter_primary_key: false,
        },
    },
];

const JDBC_DRIVER: ConnectionStringDriver = {
    id: 'jdbc',
    capabilities: {
        schemas: false,
        views: false,
        routines: false,
        file_based: false,
        folder_based: false,
        connection_string: true,
        connection_string_example: 'jdbc:h2:tcp://localhost/~/test',
        connection_uri: true,
        identifier_quote: '"',
        alter_primary_key: false,
    },
};

const ATLAS_URI =
    'mongodb+srv://user:pass@cluster0.xxxxx.mongodb.net/?tls=true&retryWrites=true&w=majority&appName=Cluster0';

describe('connectionStringParser', () => {
    describe('parseConnectionString', () => {
        it('should parse MySQL connection string', () => {
            const result = parseConnectionString(
                'mysql://root:password@localhost:3306/mydb',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('mysql');
                expect(result.params.host).toBe('localhost');
                expect(result.params.port).toBe(3306);
                expect(result.params.username).toBe('root');
                expect(result.params.password).toBe('password');
                expect(result.params.database).toBe('mydb');
            }
        });

        it('should parse MySQL connection string without port', () => {
            const result = parseConnectionString('mysql://root@localhost/mydb', CAPABILITY_DRIVERS);
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('mysql');
                expect(result.params.host).toBe('localhost');
                expect(result.params.port).toBeUndefined();
                expect(result.params.username).toBe('root');
                expect(result.params.password).toBeUndefined();
                expect(result.params.database).toBe('mydb');
            }
        });

        it('should parse MySQL connection string without credentials', () => {
            const result = parseConnectionString('mysql://localhost/mydb', CAPABILITY_DRIVERS);
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('mysql');
                expect(result.params.host).toBe('localhost');
                expect(result.params.username).toBeUndefined();
                expect(result.params.password).toBeUndefined();
                expect(result.params.database).toBe('mydb');
            }
        });

        it('should parse PostgreSQL connection string', () => {
            const result = parseConnectionString(
                'postgres://user:pass@db.example.com:5432/mydb',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('postgres');
                expect(result.params.host).toBe('db.example.com');
                expect(result.params.port).toBe(5432);
                expect(result.params.username).toBe('user');
                expect(result.params.password).toBe('pass');
                expect(result.params.database).toBe('mydb');
            }
        });

        it('should parse postgresql:// as postgres via protocol alias', () => {
            const result = parseConnectionString(
                'postgresql://user:pass@localhost:5432/mydb',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('postgres');
                expect(result.params.host).toBe('localhost');
                expect(result.params.port).toBe(5432);
                expect(result.params.username).toBe('user');
                expect(result.params.password).toBe('pass');
                expect(result.params.database).toBe('mydb');
            }
        });

        it('should parse mariadb:// as mysql via protocol alias', () => {
            const result = parseConnectionString('mariadb://user@host/db', CAPABILITY_DRIVERS);
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('mysql');
            }
        });

        it('should resolve aliases against provided drivers when no builtin fallback exists', () => {
            // 'postgres' is no longer in BUILTIN_DRIVER_IDS (the built-in driver
            // was removed), so the fallback path can't resolve postgres/postgresql.
            // Pass CAPABILITY_DRIVERS explicitly — this mirrors how NewConnectionModal
            // calls parseConnectionString in production (always passes drivers).
            const postgresql = parseConnectionString(
                'postgresql://user@host/db',
                CAPABILITY_DRIVERS,
            );
            expect(postgresql.success).toBe(true);
            if (postgresql.success) {
                expect(postgresql.params.driver).toBe('postgres');
            }

            const mariadb = parseConnectionString('mariadb://user@host/db', CAPABILITY_DRIVERS);
            expect(mariadb.success).toBe(true);
            if (mariadb.success) {
                expect(mariadb.params.driver).toBe('mysql');
            }
        });

        it('should parse sqlite3:// as sqlite via protocol alias', () => {
            const result = parseConnectionString(
                'sqlite3:///path/to/database.db',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('sqlite');
                expect(result.params.database).toBe('path/to/database.db');
            }
        });

        it('should not let an alias override an explicitly registered protocol', () => {
            const drivers: ConnectionStringDriver[] = [
                createRemoteDriver('mysql', 'mysql://user:pass@localhost:3306/db'),
                createRemoteDriver('mariadb-plugin', 'mariadb://user:pass@localhost:3306/db'),
            ];

            const result = parseConnectionString('mariadb://user@host/db', drivers);
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('mariadb-plugin');
            }
        });

        it('should parse SQLite connection string', () => {
            const result = parseConnectionString(
                'sqlite:///path/to/database.db',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('sqlite');
                expect(result.params.database).toBe('path/to/database.db');
                expect(result.params.host).toBeUndefined();
                expect(result.params.port).toBeUndefined();
            }
        });

        it('should parse SQLite with absolute path', () => {
            const result = parseConnectionString(
                'sqlite:////absolute/path/db.sqlite',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('sqlite');
                expect(result.params.database).toBe('/absolute/path/db.sqlite');
            }
        });

        it.each([
            ['sqlite:///../archive.db', '../archive.db'],
            ['sqlite:///./app.db', './app.db'],
            ['sqlite:////srv/db/../archive.db?mode=ro', '/srv/db/../archive.db'],
            ['sqlite3:///%2E%2E/x%20y.db', '../x y.db'],
        ])('should keep the dot segments of the SQLite path %s', (connectionString, database) => {
            const result = parseConnectionString(connectionString, CAPABILITY_DRIVERS);
            expect(result.success && result.params.database).toBe(database);
        });

        it('should keep a database named with dot segments', () => {
            const result = parseConnectionString(
                'postgres://u@[::1]:5432/..?sslmode=require#x',
                CAPABILITY_DRIVERS,
            );
            expect(result.success && result.params).toMatchObject({
                host: '::1',
                port: 5432,
                username: 'u',
                database: '..',
                ssl_mode: 'require',
            });
        });

        it('should decode URL-encoded characters in credentials', () => {
            const result = parseConnectionString(
                'mysql://user%40domain:password%23123@host/db',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.username).toBe('user@domain');
                expect(result.params.password).toBe('password#123');
            }
        });

        it('should decode URL-encoded characters in database name', () => {
            const result = parseConnectionString(
                'mysql://localhost/my%20database',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.database).toBe('my database');
            }
        });

        it('should handle IPv4 addresses', () => {
            const result = parseConnectionString(
                'mysql://user@192.168.1.100:3306/db',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.host).toBe('192.168.1.100');
            }
        });

        it('should handle connection string with query parameters', () => {
            const result = parseConnectionString(
                'mysql://user:pass@localhost:3306/db?ssl_mode=require',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.database).toBe('db');
            }
        });

        it('should fail for empty string', () => {
            const result = parseConnectionString('', CAPABILITY_DRIVERS);
            expect(result.success).toBe(false);
            if (!result.success) {
                expect(result.error).toBe('Connection string is empty');
            }
        });

        it('should fail for whitespace-only string', () => {
            const result = parseConnectionString('   ', CAPABILITY_DRIVERS);
            expect(result.success).toBe(false);
            if (!result.success) {
                expect(result.error).toBe('Connection string is empty');
            }
        });

        it('should fail for invalid URL format', () => {
            const result = parseConnectionString('not-a-valid-url', CAPABILITY_DRIVERS);
            expect(result.success).toBe(false);
            if (!result.success) {
                expect(result.error).toBe('Invalid connection string format');
            }
        });

        it('should fail for unsupported driver', () => {
            const result = parseConnectionString('oracle://user@host/db', CAPABILITY_DRIVERS);
            expect(result.success).toBe(false);
            if (!result.success) {
                expect(result.error).toContain('Unsupported database driver');
            }
        });

        it('should fail for SQLite without path', () => {
            const result = parseConnectionString('sqlite://', CAPABILITY_DRIVERS);
            expect(result.success).toBe(false);
            if (!result.success) {
                expect(result.error).toContain('must include a database path');
            }
        });

        it('should fail for remote database without database name', () => {
            const result = parseConnectionString('mysql://user@localhost', CAPABILITY_DRIVERS);
            expect(result.success).toBe(false);
            if (!result.success) {
                expect(result.error).toContain('Database name is required');
            }
        });

        it('should parse database name for capability-driven multi-database drivers', () => {
            const result = parseConnectionString(
                'postgresql://user:pass@db.example.com:5432/analytics',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('postgres');
                expect(result.params.database).toBe('analytics');
            }
        });
    });

    describe('JDBC connection strings and URL options', () => {
        it('parses JDBC PostgreSQL and MySQL URLs like their standard forms', () => {
            const postgres = parseConnectionString(
                'jdbc:postgresql://db.example.com:5432/app?user=alice&password=secret',
                CAPABILITY_DRIVERS,
            );
            const mysql = parseConnectionString(
                'jdbc:mysql://mysql.example.com:3306/app',
                CAPABILITY_DRIVERS,
            );
            expect(postgres).toEqual(
                parseConnectionString(
                    'postgresql://db.example.com:5432/app?user=alice&password=secret',
                    CAPABILITY_DRIVERS,
                ),
            );
            expect(mysql).toEqual(
                parseConnectionString('mysql://mysql.example.com:3306/app', CAPABILITY_DRIVERS),
            );
            expect(postgres.success && postgres.params.username).toBe('alice');
            expect(postgres.success && postgres.params.password).toBe('secret');
            expect(mysql.success && mysql.params.driver).toBe('mysql');
        });

        it('reads URL query credentials when the authority contains none', () => {
            const result = parseConnectionString(
                'mysql://db.example.com/app?username=a%2Bb&password=p%26q',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.username).toBe('a+b');
                expect(result.params.password).toBe('p&q');
            }
        });

        it('does not mix query credentials with authority credentials', () => {
            const result = parseConnectionString(
                'postgres://authority@host/db?user=query&password=querypass',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.username).toBe('authority');
                expect(result.params.password).toBeUndefined();
            }
        });

        it('parses PostgreSQL sslmode and ssl-mode into connection parameters', () => {
            const result = parseConnectionString(
                'jdbc:postgresql://host/app?user=alice&sslmode=require',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.ssl_mode).toBe('require');
                expect(toConnectionParams(result.params).ssl_mode).toBe('require');
            }
            const verify = parseConnectionString(
                'postgres://host/app?ssl-mode=verify-full',
                CAPABILITY_DRIVERS,
            );
            expect(verify.success && verify.params.ssl_mode).toBe('verify-full');
        });

        it("maps MySQL TLS options to the connection form's supported values", () => {
            const required = parseConnectionString(
                'jdbc:mysql://host/app?ssl-mode=require',
                CAPABILITY_DRIVERS,
            );
            expect(required.success && required.params.ssl_mode).toBe('required');
            const ca = parseConnectionString(
                'mysql://host/app?sslmode=verify-ca',
                CAPABILITY_DRIVERS,
            );
            expect(ca.success && ca.params.ssl_mode).toBe('verify_ca');
            const identity = parseConnectionString(
                'mysql://host/app?ssl-mode=verify-identity',
                CAPABILITY_DRIVERS,
            );
            expect(identity.success && identity.params.ssl_mode).toBe('verify_identity');
        });

        it('rejects a TLS value the driver does not know instead of dropping it', () => {
            expect(
                parseConnectionString('postgres://host/app?sslmode=unknown', CAPABILITY_DRIVERS),
            ).toEqual({
                success: false,
                error: 'Unsupported TLS setting: sslmode=unknown',
                unsupportedSslSetting: 'sslmode=unknown',
            });
            const mysql = parseConnectionString(
                'mysql://host/app?ssl-mode=allow',
                CAPABILITY_DRIVERS,
            );
            expect(!mysql.success && mysql.unsupportedSslSetting).toBe('ssl-mode=allow');
        });

        it('honors case-insensitive JDBC sslMode keys without weakening MySQL verification', () => {
            for (const [parameter, expected] of [
                ['sslMode=VERIFY_IDENTITY', 'verify_identity'],
                ['SSLMode=verify_ca', 'verify_ca'],
                ['sslMode=DISABLED', 'disabled'],
            ]) {
                const parsed = parseConnectionString(
                    `jdbc:mysql://127.0.0.1:3306/app?${parameter}`,
                    CAPABILITY_DRIVERS,
                );
                expect(parsed.success && parsed.params.ssl_mode).toBe(expected);
            }
            for (const query of [
                'ssl-mode=DISABLED&sslMode=VERIFY_IDENTITY',
                'sslMode=VERIFY_IDENTITY&ssl-mode=DISABLED',
                'sslmode=disable&ssl_mode=verify_identity',
            ]) {
                const conflict = parseConnectionString(
                    `jdbc:mysql://host/app?${query}`,
                    CAPABILITY_DRIVERS,
                );
                expect(conflict.success && conflict.params.ssl_mode).toBe('verify_identity');
            }

            const pg = parseConnectionString(
                'jdbc:postgresql://host/app?SSLMode=VERIFY-FULL',
                CAPABILITY_DRIVERS,
            );
            expect(pg.success && pg.params.ssl_mode).toBe('verify-full');
        });

        it('recognizes only supported JDBC URLs, preserving opaque JDBC plugin URLs', () => {
            expect(
                looksLikeConnectionString('jdbc:postgresql://host/app', CAPABILITY_DRIVERS),
            ).toBe(true);
            expect(looksLikeConnectionString('jdbc:mysql://host/app', CAPABILITY_DRIVERS)).toBe(
                true,
            );
            expect(looksLikeConnectionString('jdbc:oracle://host/app', CAPABILITY_DRIVERS)).toBe(
                false,
            );
            const opaque = 'jdbc:h2:mem:test';
            const result = parseConnectionString(opaque, [JDBC_DRIVER]);
            expect(result.success && result.params.connection_uri).toBe(opaque);

            // A separately installed JDBC passthrough driver remains authoritative
            // even when its URI uses a PostgreSQL-like nested scheme.
            const nested = 'jdbc:postgresql://host/app';
            const nestedResult = parseConnectionString(nested, [
                JDBC_DRIVER,
                ...CAPABILITY_DRIVERS,
            ]);
            expect(nestedResult.success && nestedResult.params.driver).toBe('jdbc');
            expect(nestedResult.success && nestedResult.params.connection_uri).toBe(nested);
        });

        it('does not rewrite passthrough MongoDB URIs or their credentials', () => {
            const result = parseConnectionString(ATLAS_URI, URI_PASSTHROUGH_DRIVERS);
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.connection_uri).toBe(ATLAS_URI);
                expect(result.params.ssl_mode).toBeUndefined();
            }
        });
    });

    describe('toConnectionParams', () => {
        it('should convert parsed result to ConnectionParams', () => {
            const parsed: ParsedConnectionString = {
                driver: 'mysql',
                host: 'localhost',
                port: 3306,
                username: 'root',
                password: 'pass',
                database: 'mydb',
            };

            const params = toConnectionParams(parsed);
            expect(params.driver).toBe('mysql');
            expect(params.host).toBe('localhost');
            expect(params.port).toBe(3306);
            expect(params.username).toBe('root');
            expect(params.password).toBe('pass');
            expect(params.database).toBe('mydb');
        });

        it('should handle optional fields', () => {
            const parsed: ParsedConnectionString = {
                driver: 'sqlite',
                database: '/path/to/db.sqlite',
            };

            const params = toConnectionParams(parsed);
            expect(params.driver).toBe('sqlite');
            expect(params.database).toBe('/path/to/db.sqlite');
            expect(params.host).toBeUndefined();
            expect(params.port).toBeUndefined();
            expect(params.username).toBeUndefined();
            expect(params.password).toBeUndefined();
        });
    });

    describe('looksLikeConnectionString', () => {
        it('should return true for mysql://', () => {
            expect(looksLikeConnectionString('mysql://user@host/db', CAPABILITY_DRIVERS)).toBe(
                true,
            );
        });

        it('should return true for mariadb://', () => {
            expect(looksLikeConnectionString('mariadb://user@host/db', CAPABILITY_DRIVERS)).toBe(
                true,
            );
        });

        it('should return true for postgres://', () => {
            expect(looksLikeConnectionString('postgres://user@host/db', CAPABILITY_DRIVERS)).toBe(
                true,
            );
        });

        it('should return true for postgresql://', () => {
            expect(looksLikeConnectionString('postgresql://user@host/db', CAPABILITY_DRIVERS)).toBe(
                true,
            );
        });

        it('should return true for sqlite://', () => {
            expect(looksLikeConnectionString('sqlite:///path/to/db', CAPABILITY_DRIVERS)).toBe(
                true,
            );
        });

        it('should return false for empty string', () => {
            expect(looksLikeConnectionString('', CAPABILITY_DRIVERS)).toBe(false);
        });

        it('should return false for regular string', () => {
            expect(looksLikeConnectionString('localhost', CAPABILITY_DRIVERS)).toBe(false);
        });

        it('should return false for arbitrary URL', () => {
            expect(looksLikeConnectionString('https://example.com', CAPABILITY_DRIVERS)).toBe(
                false,
            );
        });

        it('should accept aliases for drivers whose example uses the canonical protocol', () => {
            const realisticDrivers: ConnectionStringDriver[] = [
                createRemoteDriver('postgres', 'postgres://user:pass@localhost:5432/db'),
            ];

            expect(looksLikeConnectionString('postgresql://user@host/db', realisticDrivers)).toBe(
                true,
            );
        });

        it('should use provided driver capabilities to validate protocols', () => {
            const restrictedDrivers: ConnectionStringDriver[] = [
                createRemoteDriver('postgres', 'postgresql://user:pass@localhost:5432/db'),
            ];

            expect(looksLikeConnectionString('postgresql://user@host/db', restrictedDrivers)).toBe(
                true,
            );
            expect(looksLikeConnectionString('mysql://user@host/db', restrictedDrivers)).toBe(
                false,
            );
        });

        it('should return true for sqlite3:// alias', () => {
            expect(looksLikeConnectionString('sqlite3:///path/to/db', CAPABILITY_DRIVERS)).toBe(
                true,
            );
        });

        it('should be case insensitive for protocol', () => {
            expect(looksLikeConnectionString('MYSQL://user@host/db', CAPABILITY_DRIVERS)).toBe(
                true,
            );
            expect(looksLikeConnectionString('PostgreSQL://user@host/db', CAPABILITY_DRIVERS)).toBe(
                true,
            );
        });
    });

    describe('getSupportedConnectionStringProtocols', () => {
        it('should include aliases alongside canonical protocols', () => {
            const protocols = getSupportedConnectionStringProtocols(CAPABILITY_DRIVERS);
            expect(protocols).toContain('postgres');
            expect(protocols).toContain('postgresql');
            expect(protocols).toContain('mysql');
            expect(protocols).toContain('mariadb');
            expect(protocols).toContain('sqlite');
            expect(protocols).toContain('sqlite3');
        });

        it('should include aliases for provided drivers', () => {
            const protocols = getSupportedConnectionStringProtocols(CAPABILITY_DRIVERS);
            expect(protocols).toContain('postgresql');
            expect(protocols).toContain('mariadb');
        });
    });
    describe('URI passthrough drivers', () => {
        it.each(['mongodb:', 'mongodb:foo', 'mongodb:foo://bar', 'mongodb+srv:foo'])(
            'rejects an opaque MongoDB URI (%s)',
            (uri) => {
                expect(parseConnectionString(uri, URI_PASSTHROUGH_DRIVERS)).toEqual({
                    success: false,
                    error: 'Invalid connection string format',
                });
                expect(looksLikeConnectionString(uri, URI_PASSTHROUGH_DRIVERS)).toBe(false);
            },
        );

        it.each([
            'jdbc:h2:mem:test',
            'jdbc:h2:./data/test',
            'jdbc:h2:tcp://localhost/~/test',
            'jdbc:h2:ssl://localhost/~/test',
        ])('preserves an H2 connection string (%s)', (uri) => {
            const result = parseConnectionString(uri, [JDBC_DRIVER]);
            expect(result.success).toBe(true);
            expect(looksLikeConnectionString(uri, [JDBC_DRIVER])).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('jdbc');
                expect(result.params.connection_uri).toBe(uri);
            }
        });

        it('should accept a plugin-declared extra scheme', () => {
            expect(getSupportedConnectionStringProtocols(URI_PASSTHROUGH_DRIVERS)).toContain(
                'mongodb+srv',
            );
            expect(looksLikeConnectionString(ATLAS_URI, URI_PASSTHROUGH_DRIVERS)).toBe(true);
        });

        it('should not let a declared scheme displace another driver', () => {
            // Drivers reach the parser sorted by id, so a plugin sorting after
            // `postgres` must not capture connection strings meant for it.
            const shadowing: ConnectionStringDriver[] = [
                ...CAPABILITY_DRIVERS,
                {
                    id: 'zz-shadow' as ConnectionStringDriver['id'],
                    capabilities: {
                        schemas: false,
                        views: false,
                        routines: false,
                        file_based: false,
                        folder_based: false,
                        connection_string: true,
                        connection_string_example: 'zz-shadow://user:pass@localhost/db',
                        connection_uri: true,
                        connection_uri_schemes: ['postgres'],
                        identifier_quote: '"',
                        alter_primary_key: false,
                    },
                },
            ];

            const result = parseConnectionString(
                'postgres://user:pass@localhost:5432/mydb',
                shadowing,
            );

            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('postgres');
                // The built-in driver is not passthrough, so the URI must stay
                // decomposed rather than being handed over verbatim.
                expect(result.params.connection_uri).toBeUndefined();
                expect(result.params.password).toBe('pass');
            }
        });

        it('should preserve an Atlas URI verbatim, query parameters included', () => {
            const result = parseConnectionString(ATLAS_URI, URI_PASSTHROUGH_DRIVERS);

            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('mongodb');
                expect(result.params.connection_uri).toBe(ATLAS_URI);
                expect(toConnectionParams(result.params).connection_uri).toBe(ATLAS_URI);
            }
        });

        it('should accept a MongoDB replica-set URI with multiple hosts', () => {
            const uri =
                'mongodb://user:pass@server1.example.com:27017,server2.example.com:27018,server3.example.com:27019/mydatabase?replicaSet=rs0&authSource=admin';
            const result = parseConnectionString(uri, URI_PASSTHROUGH_DRIVERS);

            expect(result.success).toBe(true);
            expect(looksLikeConnectionString(uri, URI_PASSTHROUGH_DRIVERS)).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('mongodb');
                expect(result.params.host).toBe('server1.example.com');
                expect(result.params.port).toBe(27017);
                expect(result.params.username).toBe('user');
                expect(result.params.database).toBe('mydatabase');
                expect(result.params.password).toBeUndefined();
                expect(result.params.connection_uri).toBe(uri);
            }
        });

        it('should not require a database path', () => {
            const result = parseConnectionString(ATLAS_URI, URI_PASSTHROUGH_DRIVERS);

            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.database).toBe('');
            }
        });

        it('should surface host and username for display without dropping the URI', () => {
            const result = parseConnectionString(ATLAS_URI, URI_PASSTHROUGH_DRIVERS);

            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.host).toBe('cluster0.xxxxx.mongodb.net');
                expect(result.params.username).toBe('user');
                // The URI is the only copy of the password: never mirrored into a
                // field that could be persisted in plaintext.
                expect(result.params.password).toBeUndefined();
            }
        });

        it('should keep the exact URI when it already carries a database', () => {
            const uri = 'mongodb+srv://user:pass@cluster0.example.net/app?w=majority';
            const result = parseConnectionString(uri, URI_PASSTHROUGH_DRIVERS);

            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.connection_uri).toBe(uri);
                expect(result.params.database).toBe('app');
            }
        });

        it('should still require a database for non-passthrough drivers', () => {
            const result = parseConnectionString(
                'postgres://user:pass@localhost:5432/',
                URI_PASSTHROUGH_DRIVERS,
            );

            expect(result.success).toBe(false);
            if (!result.success) {
                expect(result.error).toBe('Database name is required in connection string');
            }
            expect(
                parseConnectionString(
                    'postgres://user:pass@localhost:5432/appdb',
                    URI_PASSTHROUGH_DRIVERS,
                ).success,
            ).toBe(true);
        });

        it('should not set connection_uri for non-passthrough drivers', () => {
            const result = parseConnectionString(
                'postgres://user:pass@localhost:5432/appdb',
                URI_PASSTHROUGH_DRIVERS,
            );

            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.connection_uri).toBeUndefined();
                expect(toConnectionParams(result.params).connection_uri).toBeUndefined();
            }
        });

        it('should still reject an unknown scheme with the existing error shape', () => {
            const result = parseConnectionString(
                'cassandra://user:pass@localhost:9042/db',
                URI_PASSTHROUGH_DRIVERS,
            );

            expect(result.success).toBe(false);
            if (!result.success) {
                expect(result.error).toMatch(
                    /^Unsupported database driver: cassandra\. Supported: /,
                );
                expect(result.error).toContain('mongodb+srv');
            }
        });
    });

    describe('MySQL Unix socket', () => {
        it('imports ?socket= as the socket path', () => {
            const result = parseConnectionString(
                'mysql://root@localhost/db?socket=/tmp/mysql.sock',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) {
                expect(result.params.driver).toBe('mysql');
                expect(result.params.unix_socket_path).toBe('/tmp/mysql.sock');
                expect(result.params.username).toBe('root');
                expect(result.params.database).toBe('db');
                expect(toConnectionParams(result.params).unix_socket_path).toBe('/tmp/mysql.sock');
            }
        });

        it('decodes a percent-encoded socket path', () => {
            const result = parseConnectionString(
                'mysql://root@localhost/db?socket=%2Fvar%2Frun%2Fmysqld%2Fmysqld.sock',
                CAPABILITY_DRIVERS,
            );
            expect(result.success && result.params.unix_socket_path).toBe(
                '/var/run/mysqld/mysqld.sock',
            );
        });

        it('leaves the socket path unset without the parameter or when it is blank', () => {
            for (const uri of [
                'mysql://root@localhost:3306/db',
                'mysql://root@localhost/db?socket=',
                'mysql://root@localhost/db?socket=%20%20',
            ]) {
                const result = parseConnectionString(uri, CAPABILITY_DRIVERS);
                expect(result.success).toBe(true);
                if (result.success) expect(result.params.unix_socket_path).toBeUndefined();
            }
        });

        it('follows the unix_socket capability, not the driver id', () => {
            const mariadb: ConnectionStringDriver = {
                id: 'mariadb',
                capabilities: {
                    ...createRemoteDriver('mariadb', 'mariadb://user:pass@localhost:3306/db')
                        .capabilities,
                    unix_socket: true,
                },
            };
            const result = parseConnectionString('mariadb://root@localhost/db?socket=/tmp/m.sock', [
                mariadb,
            ]);
            expect(result.success && result.params.unix_socket_path).toBe('/tmp/m.sock');
        });

        it('ignores ?socket= for other drivers', () => {
            const result = parseConnectionString(
                'postgres://user@localhost/db?socket=/tmp/.s.PGSQL.5432',
                CAPABILITY_DRIVERS,
            );
            expect(result.success).toBe(true);
            if (result.success) expect(result.params.unix_socket_path).toBeUndefined();
        });
    });
});

describe('connection strings with a % that is not an escape', () => {
    const params = (connectionString: string) => {
        const result = parseConnectionString(connectionString, CAPABILITY_DRIVERS);
        if (!result.success) throw new Error(result.error);
        return result.params;
    };

    it('keeps a pasted password, username or database as typed instead of throwing', () => {
        expect(params('postgres://user:pa%ss@localhost:5432/db').password).toBe('pa%ss');
        expect(params('postgres://us%er:pw@localhost/db').username).toBe('us%er');
        expect(params('postgres://user:pw@localhost/50%off').database).toBe('50%off');
    });

    it('keeps the other characters the URL parser escapes in the same part', () => {
        expect(params('postgres://user:50%off=yes;1@localhost/db').password).toBe('50%off=yes;1');
        expect(params('mysql://us%er|x:a%b^c d@localhost/db')).toMatchObject({
            username: 'us%er|x',
            password: 'a%b^c d',
        });
        expect(params('postgres://user:100%é@localhost/db').password).toBe('100%é');
    });

    it('decodes the valid escapes next to a % that is not one', () => {
        expect(params('postgres://user:pa%ss%40x@localhost/my%20db%')).toMatchObject({
            password: 'pa%ss@x',
            database: 'my db%',
        });
        // %E9 alone is not valid UTF-8.
        expect(params('postgres://user:caf%E9=1@localhost/db').password).toBe('caf%E9=1');
    });

    it('still decodes valid escapes', () => {
        expect(params('postgres://user:p%40ss@localhost/my%20db')).toMatchObject({
            password: 'p@ss',
            database: 'my db',
        });
    });

    it('keeps a local database path with a %', () => {
        expect(params('sqlite:///tmp/50%.db').database).toBe('tmp/50%.db');
    });
});

describe('connection strings with an IPv6 host', () => {
    const params = (connectionString: string, drivers = CAPABILITY_DRIVERS) => {
        const result = parseConnectionString(connectionString, drivers);
        if (!result.success) throw new Error(result.error);
        return result.params;
    };

    it('drops the URL brackets so the host field holds the bare address', () => {
        expect(params('postgres://user:pw@[::1]:5432/db')).toMatchObject({
            host: '::1',
            port: 5432,
            database: 'db',
        });
        expect(params('mysql://root@[2001:db8::10]/app').host).toBe('2001:db8::10');
    });

    it('keeps a host name or IPv4 address unchanged', () => {
        expect(params('postgres://user@db.example.com/db').host).toBe('db.example.com');
        expect(params('mysql://root@127.0.0.1:3306/app').host).toBe('127.0.0.1');
    });

    it('drops the brackets from the displayed host of a passthrough URI', () => {
        expect(params('mongodb://user@[::1]:27017/app', URI_PASSTHROUGH_DRIVERS).host).toBe('::1');
    });
});

describe('getConnectionStringProtocol', () => {
    it('prefers the scheme of the declared example', () => {
        expect(getConnectionStringProtocol('postgres', CAPABILITY_DRIVERS)).toEqual({
            protocol: 'postgres',
            local: false,
            passthrough: false,
            unixSocket: false,
            sslModes: POSTGRES_SSL_MODES,
        });
        expect(getConnectionStringProtocol('mysql', CAPABILITY_DRIVERS)?.unixSocket).toBe(true);
    });

    it('uses the driver id for a local driver without an example', () => {
        expect(getConnectionStringProtocol('sqlite', CAPABILITY_DRIVERS)).toMatchObject({
            protocol: 'sqlite',
            local: true,
        });
    });

    it('falls back to the built-in drivers when none are given', () => {
        expect(getConnectionStringProtocol('mysql')?.protocol).toBe('mysql');
    });

    it('picks a scheme that parses back to a plugin driver', () => {
        const drivers: ConnectionStringDriver[] = [
            ...CAPABILITY_DRIVERS,
            createRemoteDriver('pg-plugin', 'postgresql://user:pass@localhost:5432/db'),
        ];
        const resolved = getConnectionStringProtocol('pg-plugin', drivers);
        expect(resolved?.protocol).toBe('postgresql');
        const parsed = parseConnectionString(`${resolved?.protocol}://h/db`, drivers);
        expect(parsed.success && parsed.params.driver).toBe('pg-plugin');
    });

    it('keeps the example scheme of a driver whose schemes another driver claims', () => {
        // The PostgreSQL plugin sorts after the deprecated built-in and takes
        // `postgres://` on import; the built-in still writes `postgres://`.
        const drivers: ConnectionStringDriver[] = [
            ...CAPABILITY_DRIVERS,
            createRemoteDriver('postgresql', 'postgres://user:pass@localhost:5432/db'),
        ];
        const parsed = parseConnectionString('postgres://h/db', drivers);
        expect(parsed.success && parsed.params.driver).toBe('postgresql');
        expect(getConnectionStringProtocol('postgres', drivers)?.protocol).toBe('postgres');
        expect(getConnectionStringProtocol('postgresql', drivers)?.protocol).toBe('postgres');
    });

    it('reports passthrough drivers', () => {
        expect(getConnectionStringProtocol('mongodb', URI_PASSTHROUGH_DRIVERS)).toMatchObject({
            protocol: 'mongodb',
            passthrough: true,
        });
    });

    it('returns null for a driver without a known protocol', () => {
        expect(getConnectionStringProtocol('unknown', CAPABILITY_DRIVERS)).toBeNull();
        const optedOut: ConnectionStringDriver = {
            id: 'oracle',
            capabilities: {
                schemas: true,
                views: true,
                routines: true,
                file_based: false,
                folder_based: false,
                connection_string: false,
                identifier_quote: '"',
                alter_primary_key: true,
            },
        };
        expect(getConnectionStringProtocol('oracle', [optedOut])).toBeNull();
    });
});

describe('driver-declared SSL modes', () => {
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

    function sslDriver(
        id: string,
        example: string,
        overrides: Partial<NonNullable<ConnectionStringDriver['capabilities']>> = {},
    ): ConnectionStringDriver {
        const base = createRemoteDriver(id, example);
        return {
            id,
            capabilities: {
                ...base.capabilities!,
                supports_ssl: true,
                ssl_modes: HTTPS_MODES,
                ...overrides,
            },
        };
    }

    const CLICKHOUSE = sslDriver('clickhouse', '');
    const OLAP = sslDriver('olap-http', 'olap://default@localhost:8123/default');
    const DRIVERS = [...CAPABILITY_DRIVERS, CLICKHOUSE, OLAP];

    it('imports the TLS setting of a pasted ClickHouse URL', () => {
        const result = parseConnectionString(
            'clickhouse://analytics.example:8443/default?secure=true',
            DRIVERS,
        );
        expect(result).toEqual({
            success: true,
            params: expect.objectContaining({
                driver: 'clickhouse',
                host: 'analytics.example',
                port: 8443,
                database: 'default',
                ssl_mode: 'require',
            }),
        });
    });

    it.each([
        ['ssl=true', 'require'],
        ['secure=true', 'require'],
        ['sslmode=require', 'require'],
        ['ssl=false', 'disable'],
        ['secure=false', 'disable'],
        ['sslmode=disable', 'disable'],
    ])('reads %s as %s for any plugin id and scheme', (query, mode) => {
        for (const url of [
            `clickhouse://h:8123/default?${query}`,
            `olap://h:8123/default?${query}`,
        ]) {
            const result = parseConnectionString(url, DRIVERS);
            expect(result.success && result.params.ssl_mode).toBe(mode);
        }
    });

    it('lets the strongest requested mode win over a conflicting alias', () => {
        for (const query of ['ssl=false&secure=true', 'secure=true&sslmode=disable']) {
            const result = parseConnectionString(`olap://h/default?${query}`, DRIVERS);
            expect(result.success && result.params.ssl_mode).toBe('require');
        }
    });

    it('rejects an unrecognized TLS value instead of keeping the weaker default', () => {
        for (const query of ['secure=maybe', 'sslmode=verify-full', 'ssl=true&secure=yes']) {
            const result = parseConnectionString(`clickhouse://h/default?${query}`, DRIVERS);
            expect(result.success).toBe(false);
            expect(!result.success && result.unsupportedSslSetting).toBeTruthy();
        }
    });

    it('leaves the mode unset when the URL names none', () => {
        const result = parseConnectionString('olap://h/default?compress=1', DRIVERS);
        expect(result.success && result.params.ssl_mode).toBeUndefined();
    });

    it('prefers the declaration over the PostgreSQL scheme preset', () => {
        const pgwire = sslDriver('pgwire', 'postgresql://u@localhost/db', {
            sql_dialect: 'postgres',
        });
        const result = parseConnectionString('postgresql://h/db?ssl=true', [pgwire]);
        expect(result.success && result.params.ssl_mode).toBe('require');
    });

    it('ignores a declaration without supports_ssl', () => {
        const hidden = sslDriver('olap-http', 'olap://default@localhost:8123/default', {
            supports_ssl: false,
        });
        const result = parseConnectionString('olap://h/default?secure=maybe', [hidden]);
        expect(result.success && result.params.ssl_mode).toBeUndefined();
    });

    it('exposes the declared modes for the URL export', () => {
        expect(getConnectionStringProtocol('olap-http', DRIVERS)?.sslModes?.urlExport).toEqual({
            name: 'secure',
            values: {disable: 'false', require: 'true'},
        });
    });
});
