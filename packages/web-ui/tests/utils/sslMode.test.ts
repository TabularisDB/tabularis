import {describe, expect, it} from 'vitest';
import type {DriverCapabilities, SslModesDeclaration} from '@/types/plugins';
import {
    MYSQL_SSL_MODES,
    POSTGRES_SSL_MODES,
    getDeclaredSslModes,
    getFormSslModes,
    getSslModeOptions,
    getSslModeUrlParam,
    getUrlSslModes,
    isLocalDatabaseHost,
    readSslModeFromUrl,
    resolveSslModes,
    shouldShowUnverifiedSslHint,
    sslModeVerifiesCertificate,
    suggestedVerifyingSslMode,
    toDeclaredSslMode,
    withDeclaredSslModeDefault,
    type SslModes,
} from '@/utils/sslMode';

const HTTPS_DECLARATION: SslModesDeclaration = {
    modes: ['disable', 'require'],
    default: 'disable',
    url_params: [
        {names: ['sslmode']},
        {
            names: ['Secure', 'ssl'],
            values: {TRUE: 'require', '1': 'require', false: 'disable', '0': 'disable'},
        },
    ],
    url_export: {name: 'secure', values: {disable: 'false', require: 'true'}},
};

function capabilities(overrides: Partial<DriverCapabilities>): DriverCapabilities {
    return {
        schemas: false,
        views: true,
        routines: false,
        file_based: false,
        folder_based: false,
        identifier_quote: '"',
        alter_primary_key: false,
        ...overrides,
    };
}

function declared(declaration: SslModesDeclaration = HTTPS_DECLARATION): SslModes {
    const resolved = resolveSslModes(declaration);
    if (!resolved) throw new Error('fixture must be valid');
    return resolved;
}

function read(query: string, sslModes: SslModes | null = declared()) {
    return readSslModeFromUrl(new URLSearchParams(query), sslModes);
}

describe('sslMode', () => {
    describe('isLocalDatabaseHost', () => {
        it.each([
            undefined,
            null,
            '',
            '   ',
            'localhost',
            'LOCALHOST',
            ' localhost ',
            '127.0.0.1',
            '::1',
            '[::1]',
            '/var/run/postgresql',
            '/tmp/.s.PGSQL.5432',
            '@abstract-socket',
            '\\\\.\\pipe\\MySQL',
            '\\\\?\\pipe\\MySQL',
        ])('treats %j as local', (host) => {
            expect(isLocalDatabaseHost(host)).toBe(true);
        });

        it.each([
            'db.example.com',
            '10.0.0.8',
            'localhost.example.com',
            '::2',
            '0.0.0.0',
            '127.0.0.2',
        ])('treats %j as remote', (host) => {
            expect(isLocalDatabaseHost(host)).toBe(false);
        });
    });

    describe('resolveSslModes', () => {
        it('lower-cases parameter names and imported values, keeping the modes as declared', () => {
            const modes = declared();
            expect(modes.modes).toEqual(['disable', 'require']);
            expect(modes.default).toBe('disable');
            expect(modes.verifyingModes).toEqual([]);
            expect(modes.urlParams[0]).toEqual({names: ['sslmode'], values: null});
            expect(modes.urlParams[1].names).toEqual(['secure', 'ssl']);
            expect(modes.urlParams[1].values).toMatchObject({true: 'require', false: 'disable'});
            expect(modes.urlExport).toEqual({
                name: 'secure',
                values: {disable: 'false', require: 'true'},
            });
        });

        it('accepts a declaration with only modes and a default', () => {
            expect(resolveSslModes({modes: ['off', 'on'], default: 'on'})).toMatchObject({
                modes: ['off', 'on'],
                default: 'on',
                urlParams: [],
                urlExport: null,
            });
        });

        it.each<[string, unknown]>([
            ['no modes', {modes: [], default: 'x'}],
            ['modes that differ only in case', {modes: ['a', 'A'], default: 'a'}],
            ['a blank mode', {modes: ['a', ' '], default: 'a'}],
            ['an overlong mode', {modes: ['x'.repeat(65)], default: 'x'.repeat(65)}],
            ['too many modes', {modes: Array.from({length: 17}, (_, i) => `m${i}`), default: 'm0'}],
            ['an undeclared default', {modes: ['a'], default: 'b'}],
            ['an undeclared verifying mode', {modes: ['a'], default: 'a', verifying_modes: ['b']}],
            ['a parameter without names', {modes: ['a'], default: 'a', url_params: [{names: []}]}],
            [
                'an alias to an undeclared mode',
                {modes: ['a'], default: 'a', url_params: [{names: ['p'], values: {'1': 'b'}}]},
            ],
            ['an export no parameter reads', {modes: ['a'], default: 'a', url_export: {name: 'p'}}],
            [
                'an export of an undeclared mode',
                {
                    modes: ['a'],
                    default: 'a',
                    url_params: [{names: ['p']}],
                    url_export: {name: 'p', values: {b: '1'}},
                },
            ],
            [
                'an export that does not read back',
                {
                    ...HTTPS_DECLARATION,
                    url_export: {name: 'secure', values: {disable: 'false', require: 'on'}},
                },
            ],
            ['a string', 'require'],
            ['modes that are not a list', {modes: 'a', default: 'a'}],
        ])('rejects %s', (_name, declaration) => {
            expect(resolveSslModes(declaration as SslModesDeclaration)).toBeNull();
        });

        it('accepts the built-in presets', () => {
            expect(POSTGRES_SSL_MODES.default).toBe('prefer');
            expect(MYSQL_SSL_MODES.default).toBe('required');
        });
    });

    describe('getDeclaredSslModes', () => {
        it('reads the declaration of a driver with the SSL tab', () => {
            const caps = capabilities({supports_ssl: true, ssl_modes: HTTPS_DECLARATION});
            expect(getDeclaredSslModes(caps)?.modes).toEqual(['disable', 'require']);
        });

        it('ignores it without supports_ssl, and an invalid one', () => {
            expect(getDeclaredSslModes(capabilities({ssl_modes: HTTPS_DECLARATION}))).toBeNull();
            expect(
                getDeclaredSslModes(
                    capabilities({supports_ssl: true, ssl_modes: {modes: ['a'], default: 'b'}}),
                ),
            ).toBeNull();
            expect(getDeclaredSslModes(null)).toBeNull();
        });
    });

    describe('getFormSslModes', () => {
        it('prefers the declaration over the dialect', () => {
            const caps = capabilities({
                supports_ssl: true,
                sql_dialect: 'postgres',
                ssl_modes: HTTPS_DECLARATION,
            });
            expect(getFormSslModes(caps).modes).toEqual(['disable', 'require']);
        });

        it('keeps the built-in lists for drivers without one', () => {
            expect(
                getFormSslModes(capabilities({supports_ssl: true, sql_dialect: 'postgres'})),
            ).toBe(POSTGRES_SSL_MODES);
            expect(getFormSslModes(capabilities({supports_ssl: true, sql_dialect: 'mysql'}))).toBe(
                MYSQL_SSL_MODES,
            );
            expect(getFormSslModes(capabilities({supports_ssl: true}))).toBe(MYSQL_SSL_MODES);
            expect(getFormSslModes(undefined)).toBe(MYSQL_SSL_MODES);
        });
    });

    describe('getUrlSslModes', () => {
        it('uses the declaration under any URL scheme', () => {
            const caps = capabilities({supports_ssl: true, ssl_modes: HTTPS_DECLARATION});
            expect(getUrlSslModes(caps, 'olap')?.modes).toEqual(['disable', 'require']);
            expect(getUrlSslModes(caps, 'postgres')?.modes).toEqual(['disable', 'require']);
        });

        it('falls back to the PostgreSQL and MySQL schemes, and to none', () => {
            expect(getUrlSslModes(null, 'postgres')).toBe(POSTGRES_SSL_MODES);
            expect(getUrlSslModes(null, 'postgresql')).toBe(POSTGRES_SSL_MODES);
            expect(getUrlSslModes(null, 'mysql')).toBe(MYSQL_SSL_MODES);
            expect(getUrlSslModes(null, 'mariadb')).toBe(MYSQL_SSL_MODES);
            expect(getUrlSslModes(capabilities({supports_ssl: true}), 'clickhouse')).toBeNull();
        });
    });

    describe('readSslModeFromUrl', () => {
        it.each([
            ['ssl=true', 'require'],
            ['secure=true', 'require'],
            ['sslmode=require', 'require'],
            ['SECURE=True', 'require'],
            ['secure=1', 'require'],
            ['ssl=false', 'disable'],
            ['secure=false', 'disable'],
            ['secure=0', 'disable'],
            ['sslmode=disable', 'disable'],
            ['sslmode=DISABLE', 'disable'],
        ])('reads %s as %s', (query, mode) => {
            expect(read(query)).toEqual({mode});
        });

        it('lets the strongest mode win when aliases conflict, in any order', () => {
            expect(read('ssl=false&secure=true')).toEqual({mode: 'require'});
            expect(read('secure=true&ssl=false')).toEqual({mode: 'require'});
            expect(read('sslmode=disable&secure=true')).toEqual({mode: 'require'});
            expect(read('secure=false&secure=true')).toEqual({mode: 'require'});
            expect(read('ssl=false&sslmode=disable')).toEqual({mode: 'disable'});
            expect(read('ssl-mode=DISABLED&sslmode=verify-full', MYSQL_SSL_MODES)).toEqual({
                mode: 'verify_identity',
            });
            expect(read('sslmode=require&ssl_mode=verify-ca', POSTGRES_SSL_MODES)).toEqual({
                mode: 'verify-ca',
            });
        });

        it('reports a value the driver does not declare instead of falling back', () => {
            expect(read('secure=maybe')).toEqual({unsupported: 'secure=maybe'});
            expect(read('sslmode=verify-full')).toEqual({unsupported: 'sslmode=verify-full'});
            expect(read('secure=true&ssl=yes')).toEqual({unsupported: 'ssl=yes'});
            expect(read('sslmode=unknown', POSTGRES_SSL_MODES)).toEqual({
                unsupported: 'sslmode=unknown',
            });
        });

        it('ignores blank values, unrelated parameters and drivers without modes', () => {
            expect(read('secure=&ssl=%20')).toEqual({});
            expect(read('tls=true&compress=1')).toEqual({});
            expect(read('secure=true', null)).toEqual({});
        });
    });

    describe('toDeclaredSslMode', () => {
        it('maps a saved value to a declared mode', () => {
            expect(toDeclaredSslMode('require', declared())).toBe('require');
            expect(toDeclaredSslMode(' REQUIRE ', declared())).toBe('require');
            expect(toDeclaredSslMode('verify-full', MYSQL_SSL_MODES)).toBe('verify_identity');
            expect(toDeclaredSslMode('prefer', MYSQL_SSL_MODES)).toBe('preferred');
        });

        it('returns null for a blank or unknown value', () => {
            expect(toDeclaredSslMode('', declared())).toBeNull();
            expect(toDeclaredSslMode(undefined, declared())).toBeNull();
            expect(toDeclaredSslMode('required', POSTGRES_SSL_MODES)).toBeNull();
            expect(toDeclaredSslMode('constructor', declared())).toBeNull();
        });
    });

    describe('getSslModeUrlParam', () => {
        it('writes the canonical parameter, which reads back to the same mode', () => {
            for (const mode of ['disable', 'require']) {
                const param = getSslModeUrlParam(mode, declared());
                expect(param).not.toBeNull();
                if (!param) return;
                expect(read(`${param[0]}=${param[1]}`)).toEqual({mode});
            }
            expect(getSslModeUrlParam('require', declared())).toEqual(['secure', 'true']);
            expect(getSslModeUrlParam('verify_ca', MYSQL_SSL_MODES)).toEqual([
                'ssl-mode',
                'VERIFY_CA',
            ]);
            expect(getSslModeUrlParam('VERIFY-FULL', POSTGRES_SSL_MODES)).toEqual([
                'sslmode',
                'verify-full',
            ]);
        });

        it('writes nothing without an export, a mode or a declared match', () => {
            const noExport = declared({modes: ['off', 'on'], default: 'off'});
            expect(getSslModeUrlParam('on', noExport)).toBeNull();
            expect(getSslModeUrlParam('', declared())).toBeNull();
            expect(getSslModeUrlParam('verify-full', declared())).toBeNull();
            expect(getSslModeUrlParam('require', null)).toBeNull();
        });
    });

    describe('getSslModeOptions', () => {
        it('offers the declared modes', () => {
            expect(getSslModeOptions(declared())).toEqual(['disable', 'require']);
            expect(getSslModeOptions(declared(), '')).toEqual(['disable', 'require']);
            expect(getSslModeOptions(declared(), 'require')).toEqual(['disable', 'require']);
        });

        it('keeps a saved mode the driver does not declare', () => {
            expect(getSslModeOptions(declared(), 'required')).toEqual([
                'disable',
                'require',
                'required',
            ]);
        });
    });

    describe('withDeclaredSslModeDefault', () => {
        it('fills a blank mode with the declared default', () => {
            expect(withDeclaredSslModeDefault({ssl_mode: ''}, declared())).toEqual({
                ssl_mode: 'disable',
            });
            expect(withDeclaredSslModeDefault({host: 'h'}, declared())).toEqual({
                host: 'h',
                ssl_mode: 'disable',
            });
        });

        it('keeps a chosen mode, and leaves drivers without a declaration alone', () => {
            const chosen = {ssl_mode: 'require'};
            expect(withDeclaredSslModeDefault(chosen, declared())).toBe(chosen);
            const blank = {ssl_mode: ''};
            expect(withDeclaredSslModeDefault(blank, null)).toBe(blank);
        });
    });

    describe('sslModeVerifiesCertificate', () => {
        it('treats postgres verify modes as verifying', () => {
            expect(sslModeVerifiesCertificate('verify-ca', POSTGRES_SSL_MODES)).toBe(true);
            expect(sslModeVerifiesCertificate('VERIFY-FULL', POSTGRES_SSL_MODES)).toBe(true);
            expect(sslModeVerifiesCertificate('require', POSTGRES_SSL_MODES)).toBe(false);
            expect(sslModeVerifiesCertificate('prefer', POSTGRES_SSL_MODES)).toBe(false);
            expect(sslModeVerifiesCertificate('disable', POSTGRES_SSL_MODES)).toBe(false);
        });

        it('treats mysql verify modes, including importer spellings, as verifying', () => {
            expect(sslModeVerifiesCertificate('verify_ca', MYSQL_SSL_MODES)).toBe(true);
            expect(sslModeVerifiesCertificate('verify_identity', MYSQL_SSL_MODES)).toBe(true);
            expect(sslModeVerifiesCertificate('verify-ca', MYSQL_SSL_MODES)).toBe(true);
            expect(sslModeVerifiesCertificate('verify-full', MYSQL_SSL_MODES)).toBe(true);
            expect(sslModeVerifiesCertificate('required', MYSQL_SSL_MODES)).toBe(false);
            expect(sslModeVerifiesCertificate('preferred', MYSQL_SSL_MODES)).toBe(false);
            expect(sslModeVerifiesCertificate('disabled', MYSQL_SSL_MODES)).toBe(false);
        });

        it('treats every mode of a driver without verifying modes as not verifying', () => {
            expect(sslModeVerifiesCertificate('require', declared())).toBe(false);
        });
    });

    describe('suggestedVerifyingSslMode', () => {
        it('suggests the strongest declared verifying mode', () => {
            expect(suggestedVerifyingSslMode(POSTGRES_SSL_MODES)).toBe('verify-full');
            expect(suggestedVerifyingSslMode(MYSQL_SSL_MODES)).toBe('verify_identity');
            expect(
                suggestedVerifyingSslMode(
                    declared({
                        modes: ['off', 'tls', 'tls-verify'],
                        default: 'tls',
                        verifying_modes: ['tls-verify'],
                    }),
                ),
            ).toBe('tls-verify');
        });

        it('suggests nothing for a driver that verifies no certificate', () => {
            expect(suggestedVerifyingSslMode(declared())).toBeNull();
        });
    });

    describe('shouldShowUnverifiedSslHint', () => {
        it('shows the hint for a remote host whose mode does not verify', () => {
            const remote = 'db.example.com';
            expect(shouldShowUnverifiedSslHint(remote, 'prefer', POSTGRES_SSL_MODES)).toBe(true);
            expect(shouldShowUnverifiedSslHint(remote, 'require', POSTGRES_SSL_MODES)).toBe(true);
            expect(shouldShowUnverifiedSslHint(remote, 'disable', POSTGRES_SSL_MODES)).toBe(true);
            expect(shouldShowUnverifiedSslHint(remote, 'required', MYSQL_SSL_MODES)).toBe(true);
            expect(shouldShowUnverifiedSslHint(remote, 'preferred', MYSQL_SSL_MODES)).toBe(true);
            expect(shouldShowUnverifiedSslHint(remote, 'disabled', MYSQL_SSL_MODES)).toBe(true);
        });

        it('hides the hint for local hosts, sockets, and verifying modes', () => {
            const remote = 'db.example.com';
            expect(shouldShowUnverifiedSslHint('localhost', 'prefer', POSTGRES_SSL_MODES)).toBe(
                false,
            );
            expect(shouldShowUnverifiedSslHint('127.0.0.1', 'required', MYSQL_SSL_MODES)).toBe(
                false,
            );
            expect(shouldShowUnverifiedSslHint('::1', 'require', POSTGRES_SSL_MODES)).toBe(false);
            expect(
                shouldShowUnverifiedSslHint('/var/run/postgresql', 'prefer', POSTGRES_SSL_MODES),
            ).toBe(false);
            expect(shouldShowUnverifiedSslHint('', 'required', MYSQL_SSL_MODES)).toBe(false);
            expect(shouldShowUnverifiedSslHint(remote, 'verify-full', POSTGRES_SSL_MODES)).toBe(
                false,
            );
            expect(shouldShowUnverifiedSslHint(remote, 'verify-ca', POSTGRES_SSL_MODES)).toBe(
                false,
            );
            expect(shouldShowUnverifiedSslHint(remote, 'verify_identity', MYSQL_SSL_MODES)).toBe(
                false,
            );
            expect(shouldShowUnverifiedSslHint(remote, 'verify_ca', MYSQL_SSL_MODES)).toBe(false);
            expect(shouldShowUnverifiedSslHint(remote, 'verify-full', MYSQL_SSL_MODES)).toBe(false);
        });

        it('never suggests a verifying mode the driver does not declare', () => {
            expect(shouldShowUnverifiedSslHint('db.example.com', 'require', declared())).toBe(
                false,
            );
            expect(shouldShowUnverifiedSslHint('db.example.com', 'disable', declared())).toBe(
                false,
            );
        });
    });
});
