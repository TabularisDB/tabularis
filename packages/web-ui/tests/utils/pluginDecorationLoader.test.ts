import {execFileSync} from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
    disposePluginDecorations,
    EMPTY_DECORATIONS,
    EMPTY_TABLE_DECORATIONS,
    getDecorationRegistryRevision,
    hasColumnDecorationProviders,
    loadPluginDecorations,
    resolveColumnDecorations,
    resolveTableDecorations,
    sanitizeDecorationResult,
} from '@/utils/pluginDecorationLoader';
import type {PluginManifest, UIExtensionManifestEntry} from '@/types/plugins';
import type {ColumnDecorationContext, TableDecorationContext} from '@/types/pluginDecorations';

type ResolverFn = (
    contexts: Array<TableDecorationContext | ColumnDecorationContext>,
) => unknown[] | Promise<unknown[]>;

const guestDescriptors = vi.hoisted(() => new Map<string, unknown[] | Error>());
const guestResolvers = vi.hoisted(() => new Map<string, ResolverFn>());
const rpcCalls = vi.hoisted(
    () => [] as Array<{modulePath: string; method: string; args: unknown[]}>,
);
const rpcCloseMock = vi.hoisted(() => vi.fn());
const connectFrameMock = vi.hoisted(() => vi.fn());
const pluginFrameUrlMock = vi.hoisted(() =>
    vi.fn(
        async (pluginId: string, modulePath: string, mode: string) =>
            `tabularis-plugin://localhost/${pluginId}/__guest__.html?module=${modulePath}&mode=${mode}`,
    ),
);

vi.mock('@/plugins/sandbox/connectFrame', () => ({
    pluginFrameUrl: pluginFrameUrlMock,
    connectFrame: connectFrameMock,
}));

const activeIds = new Set<string>();

function createManifest(id: string, extensions: UIExtensionManifestEntry[]): PluginManifest {
    return {
        id,
        name: id,
        version: '0.1.0',
        description: 'Test decoration plugin',
        default_port: null,
        capabilities: {
            schemas: false,
            views: false,
            routines: false,
            file_based: false,
            folder_based: false,
            identifier_quote: '`',
            alter_primary_key: false,
        },
        ui_extensions: extensions,
    };
}

beforeEach(() => {
    guestDescriptors.clear();
    guestResolvers.clear();
    rpcCalls.length = 0;
    rpcCloseMock.mockReset();
    pluginFrameUrlMock.mockClear();
    connectFrameMock.mockReset();
    connectFrameMock.mockImplementation(async (frame: HTMLIFrameElement) => {
        const url = new URL(frame.src);
        const modulePath = url.searchParams.get('module') ?? '';
        return {
            call: vi.fn(async (method: string, args: unknown[] = []) => {
                rpcCalls.push({modulePath, method, args});
                if (method === 'decoration.load') {
                    const descriptors = guestDescriptors.get(modulePath);
                    if (descriptors instanceof Error) throw descriptors;
                    return descriptors ?? [];
                }
                if (method === 'decoration.resolve') {
                    const resolver = guestResolvers.get(modulePath);
                    if (!resolver) return [];
                    const results = await resolver(args[1] as TableDecorationContext[]);
                    if (!Array.isArray(results)) return results;
                    return results.map((entry) =>
                        entry instanceof Error ? {ok: false} : {ok: true, value: entry ?? null},
                    );
                }
                throw new Error(`Unexpected method: ${method}`);
            }),
            close: rpcCloseMock,
        };
    });
});

afterEach(() => {
    if (activeIds.size > 0) {
        disposePluginDecorations(activeIds);
        activeIds.clear();
    }
    vi.restoreAllMocks();
});

describe('pluginDecorationLoader', () => {
    it('loads a MySQL table-comment decorator in a hidden sandboxed iframe and batches tables', async () => {
        guestDescriptors.set('dist/comments.js', [{slot: 'explorer.table.decoration'}]);
        guestResolvers.set('dist/comments.js', (contexts) =>
            contexts.map(({table}) =>
                table.comment
                    ? {secondaryText: table.comment, tooltip: `${table.name} — ${table.comment}`}
                    : null,
            ),
        );

        const ids = await loadPluginDecorations(
            createManifest('table-comment-decorator', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/comments.js',
                    driver: 'mysql',
                    api_version: '0.4.3',
                },
            ]),
        );
        ids.forEach((id) => activeIds.add(id));

        expect(ids).toHaveLength(1);
        expect(pluginFrameUrlMock).toHaveBeenCalledWith(
            'table-comment-decorator',
            'dist/comments.js',
            'decoration',
        );
        const iframe = document.querySelector(
            'iframe[title="Decoration provider table-comment-decorator"]',
        );
        expect(iframe).not.toBeNull();
        expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts');

        const tables = [
            {name: 'users', comment: '用户表'},
            {name: 'audit_log', comment: null},
            {name: 'orders', comment: '订单记录'},
        ];
        const result = await resolveTableDecorations(
            {connectionId: 'conn-1', driver: 'mysql', schema: 'shop'},
            tables,
        );

        expect(result.get('users')).toEqual({
            secondaryText: '用户表',
            tooltip: 'users — 用户表',
        });
        expect(result.get('audit_log')).toBeUndefined();
        expect(result.get('orders')).toEqual({
            secondaryText: '订单记录',
            tooltip: 'orders — 订单记录',
        });

        // All 3 tables were resolved in a single batched RPC.
        const resolveCalls = rpcCalls.filter((c) => c.method === 'decoration.resolve');
        expect(resolveCalls).toHaveLength(1);

        // Subsequent call with the same tables hits the cache (zero extra RPCs).
        const cached = await resolveTableDecorations(
            {connectionId: 'conn-1', driver: 'mysql', schema: 'shop'},
            tables,
        );
        expect(cached.get('users')?.secondaryText).toBe('用户表');
        expect(rpcCalls.filter((c) => c.method === 'decoration.resolve')).toHaveLength(1);

        // Changing one table comment only fetches the changed table.
        const updated = await resolveTableDecorations(
            {connectionId: 'conn-1', driver: 'mysql', schema: 'shop'},
            [
                {name: 'users', comment: '核心用户表'},
                {name: 'audit_log', comment: null},
                {name: 'orders', comment: '订单记录'},
            ],
        );
        expect(updated.get('users')?.secondaryText).toBe('核心用户表');
        const nextResolveCalls = rpcCalls.filter((c) => c.method === 'decoration.resolve');
        expect(nextResolveCalls).toHaveLength(2);
        expect(
            (nextResolveCalls[1].args[1] as TableDecorationContext[]).map((c) => c.table.name),
        ).toEqual(['users']);
    });

    it('skips providers whose driver filter does not match and returns empty map', async () => {
        guestDescriptors.set('dist/mysql-only.js', [{slot: 'explorer.table.decoration'}]);
        guestResolvers.set('dist/mysql-only.js', () => [{secondaryText: 'should not run'}]);

        const ids = await loadPluginDecorations(
            createManifest('mysql-only', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/mysql-only.js',
                    driver: 'mysql',
                    api_version: '0.4.3',
                },
            ]),
        );
        ids.forEach((id) => activeIds.add(id));

        const result = await resolveTableDecorations(
            {connectionId: 'conn-pg', driver: 'postgres', schema: 'public'},
            [{name: 'users', comment: 'pg comment'}],
        );
        expect(result).toBe(EMPTY_TABLE_DECORATIONS);
        expect(rpcCalls.filter((c) => c.method === 'decoration.resolve')).toHaveLength(0);
    });

    it('returns at most one decoration per table using provider order', async () => {
        guestDescriptors.set('dist/first.js', [{slot: 'explorer.table.decoration'}]);
        guestDescriptors.set('dist/second.js', [{slot: 'explorer.table.decoration'}]);
        guestResolvers.set('dist/first.js', (contexts) =>
            contexts.map(({table}) =>
                table.name === 'users' ? {secondaryText: 'first-wins', badge: 'P1'} : null,
            ),
        );
        guestResolvers.set('dist/second.js', (contexts) =>
            contexts.map(({table}) => ({secondaryText: `fallback-${table.name}`})),
        );

        const secondIds = await loadPluginDecorations(
            createManifest('second-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/second.js',
                    order: 200,
                    api_version: '0.4.3',
                },
            ]),
        );
        const firstIds = await loadPluginDecorations(
            createManifest('first-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/first.js',
                    order: 10,
                    api_version: '0.4.3',
                },
            ]),
        );
        [...firstIds, ...secondIds].forEach((id) => activeIds.add(id));

        const result = await resolveTableDecorations({connectionId: 'conn-1', driver: 'mysql'}, [
            {name: 'users'},
            {name: 'orders'},
        ]);
        expect(result.get('users')).toEqual({secondaryText: 'first-wins', badge: 'P1'});
        expect(result.get('orders')).toEqual({secondaryText: 'fallback-orders'});

        // Second provider only received the unresolved `orders` table.
        const secondCall = rpcCalls.find(
            (c) => c.modulePath === 'dist/second.js' && c.method === 'decoration.resolve',
        );
        expect((secondCall?.args[1] as TableDecorationContext[]).map((c) => c.table.name)).toEqual([
            'orders',
        ]);
    });

    it('falls back to undecorated on timeout or error without poisoning the cache', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        guestDescriptors.set('dist/flaky.js', [{slot: 'explorer.table.decoration'}]);

        let attempt = 0;
        guestResolvers.set('dist/flaky.js', async () => {
            attempt += 1;
            if (attempt === 1) {
                return new Promise(() => {
                    // Never resolves to trigger timeout.
                });
            }
            return [{secondaryText: 'recovered'}];
        });

        const ids = await loadPluginDecorations(
            createManifest('flaky-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/flaky.js',
                    api_version: '0.4.3',
                },
            ]),
        );
        ids.forEach((id) => activeIds.add(id));

        const timedOut = await resolveTableDecorations(
            {connectionId: 'conn-1', driver: 'mysql'},
            [{name: 'users'}],
            {timeoutMs: 25},
        );
        expect(timedOut.size).toBe(0);
        expect(warnSpy).toHaveBeenCalled();

        // Retry after transient timeout succeeds because failed batch wasn't cached as null.
        const recovered = await resolveTableDecorations({connectionId: 'conn-1', driver: 'mysql'}, [
            {name: 'users'},
        ]);
        expect(recovered.get('users')).toEqual({secondaryText: 'recovered'});
    });

    it('distinguishes deliberate null from per-table resolver error and retries only failed tables', async () => {
        guestDescriptors.set('dist/per-table.js', [{slot: 'explorer.table.decoration'}]);
        let attempt = 0;
        guestResolvers.set('dist/per-table.js', (contexts) => {
            attempt += 1;
            return contexts.map(({table}) => {
                if (table.name === 'audit_log') return null;
                if (attempt === 1) return new Error('boom');
                return {secondaryText: 'recovered-users'};
            });
        });

        const ids = await loadPluginDecorations(
            createManifest('per-table-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/per-table.js',
                    api_version: '0.4.3',
                },
            ]),
        );
        ids.forEach((id) => activeIds.add(id));

        const tables = [{name: 'users'}, {name: 'audit_log'}];
        const first = await resolveTableDecorations(
            {connectionId: 'conn-1', driver: 'mysql'},
            tables,
        );
        expect(first.get('users')).toBeUndefined();
        expect(first.get('audit_log')).toBeUndefined();

        // Second lookup retries `users` (which errored) while keeping deliberate `null` cached for `audit_log`.
        const second = await resolveTableDecorations(
            {connectionId: 'conn-1', driver: 'mysql'},
            tables,
        );
        expect(second.get('users')).toEqual({secondaryText: 'recovered-users'});
        expect(second.get('audit_log')).toBeUndefined();

        const resolveCalls = rpcCalls.filter((c) => c.method === 'decoration.resolve');
        expect(resolveCalls).toHaveLength(2);
        expect(
            (resolveCalls[1].args[1] as TableDecorationContext[]).map((c) => c.table.name),
        ).toEqual(['users']);
    });

    it('caches resolved objects shaped like error sentinels instead of retrying them', async () => {
        guestDescriptors.set('dist/sentinel-shape.js', [{slot: 'explorer.table.decoration'}]);
        guestResolvers.set('dist/sentinel-shape.js', (contexts) =>
            contexts.map(({table}) =>
                table.name === 'legacy' ? {__decorationError: true} : {ok: false},
            ),
        );

        const ids = await loadPluginDecorations(
            createManifest('sentinel-shape-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/sentinel-shape.js',
                    api_version: '0.4.3',
                },
            ]),
        );
        ids.forEach((id) => activeIds.add(id));

        const tables = [{name: 'legacy'}, {name: 'status'}];
        await resolveTableDecorations({connectionId: 'conn-1', driver: 'mysql'}, tables);
        await resolveTableDecorations({connectionId: 'conn-1', driver: 'mysql'}, tables);

        const resolveCalls = rpcCalls.filter((c) => c.method === 'decoration.resolve');
        expect(resolveCalls).toHaveLength(1);
    });

    it('does not cache a lower-priority fallback badge when a higher-priority provider timed out', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        guestDescriptors.set('dist/p1.js', [{slot: 'explorer.table.decoration'}]);
        guestDescriptors.set('dist/p2.js', [{slot: 'explorer.table.decoration'}]);

        let p1Attempt = 0;
        guestResolvers.set('dist/p1.js', async () => {
            p1Attempt += 1;
            if (p1Attempt === 1) {
                return new Promise(() => {
                    // Never resolves to simulate transient timeout.
                });
            }
            return [{secondaryText: 'from-p1', badge: 'P1'}];
        });
        guestResolvers.set('dist/p2.js', () => [{badge: 'P2'}]);

        const p1Ids = await loadPluginDecorations(
            createManifest('p1-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/p1.js',
                    order: 10,
                    api_version: '0.4.3',
                },
            ]),
        );
        const p2Ids = await loadPluginDecorations(
            createManifest('p2-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/p2.js',
                    order: 20,
                    api_version: '0.4.3',
                },
            ]),
        );
        [...p1Ids, ...p2Ids].forEach((id) => activeIds.add(id));

        const first = await resolveTableDecorations(
            {connectionId: 'conn-1', driver: 'mysql'},
            [{name: 'users'}],
            {timeoutMs: 25},
        );
        expect(first.get('users')).toEqual({badge: 'P2'});

        const second = await resolveTableDecorations({connectionId: 'conn-1', driver: 'mysql'}, [
            {name: 'users'},
        ]);
        expect(second.get('users')).toEqual({secondaryText: 'from-p1', badge: 'P1'});
    });

    it('builds the table-comment example into a runnable classic-script bundle without CommonJS require', async () => {
        const exampleDir = path.resolve(process.cwd(), 'plugins/examples/table-comment-decorator');
        const esbuildBin = path.resolve(
            process.cwd(),
            process.platform === 'win32'
                ? 'node_modules/.bin/esbuild.cmd'
                : 'node_modules/.bin/esbuild',
        );
        const pluginApiEntry = path.resolve(process.cwd(), 'packages/plugin-api/src/index.ts');
        const code = execFileSync(
            esbuildBin,
            [
                path.join(exampleDir, 'src/index.ts'),
                '--bundle',
                '--format=iife',
                '--global-name=__tabularis_decoration__',
                `--alias:@tabularis/plugin-api=${pluginApiEntry}`,
            ],
            {encoding: 'utf8'},
        );
        expect(code).not.toContain('require(');

        const sandbox: Record<string, unknown> = {};
        vm.runInNewContext(code, sandbox);
        const exported = (
            sandbox.__tabularis_decoration__ as {
                default: {
                    __decorationSlot: string;
                    resolve: (ctx: TableDecorationContext) => unknown;
                };
            }
        )?.default;

        expect(exported.__decorationSlot).toBe('explorer.table.decoration');
        expect(
            await exported.resolve({
                connectionId: 'conn-1',
                driver: 'mysql',
                schema: 'shop',
                database: null,
                table: {name: 'orders', comment: 'Customer orders'},
            }),
        ).toEqual({
            secondaryText: 'Customer orders',
            tooltip: 'orders — Customer orders',
        });
        expect(
            await exported.resolve({
                connectionId: 'conn-1',
                driver: 'mysql',
                schema: 'shop',
                database: null,
                table: {name: 'audit_log', comment: '   '},
            }),
        ).toBeNull();
    });

    it('sanitizes control characters and enforces max lengths', () => {
        expect(sanitizeDecorationResult(null)).toBeNull();
        expect(sanitizeDecorationResult({secondaryText: '   \n\t  '})).toBeNull();
        expect(
            sanitizeDecorationResult({
                secondaryText: `  hello\x00world ${'a'.repeat(200)}`,
                badge: 'PII-TAG-1234567890-EXTRA-LONG-BADGE',
                tooltip: 'line1\nline2',
            }),
        ).toEqual({
            secondaryText: `hello world ${'a'.repeat(108)}`,
            badge: 'PII-TAG-1234567890-EXTRA',
            tooltip: 'line1 line2',
        });
    });

    it('disposes hidden frames, bumps registry revision, and skips incompatible API versions', async () => {
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const skipped = await loadPluginDecorations(
            createManifest('future-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/future.js',
                    api_version: '0.9.0',
                },
            ]),
        );
        expect(skipped).toEqual([]);
        expect(warnSpy).toHaveBeenCalled();

        guestDescriptors.set('dist/dispose.js', [{slot: 'explorer.table.decoration'}]);
        const beforeRev = getDecorationRegistryRevision();
        const ids = await loadPluginDecorations(
            createManifest('dispose-plugin', [
                {
                    slot: 'explorer.table.decoration',
                    module: 'dist/dispose.js',
                    api_version: '0.4.3',
                },
            ]),
        );
        expect(getDecorationRegistryRevision()).toBe(beforeRev + 1);
        expect(
            document.querySelector('iframe[title="Decoration provider dispose-plugin"]'),
        ).not.toBeNull();

        disposePluginDecorations(ids);
        expect(getDecorationRegistryRevision()).toBe(beforeRev + 2);
        expect(rpcCloseMock).toHaveBeenCalled();
        expect(
            document.querySelector('iframe[title="Decoration provider dispose-plugin"]'),
        ).toBeNull();
    });

    it('batches, caches, and isolates explorer.column.decoration and data-grid.column-header.decoration', async () => {
        expect(hasColumnDecorationProviders('explorer.column.decoration', 'mysql')).toBe(false);
        expect(
            await resolveColumnDecorations(
                'explorer.column.decoration',
                {connectionId: 'c1', driver: 'mysql', schema: 'shop', tableName: 'orders'},
                [{name: 'status', data_type: 'tinyint', is_pk: false, is_nullable: false}],
            ),
        ).toBe(EMPTY_DECORATIONS);

        guestDescriptors.set('dist/col.js', [{slot: 'explorer.column.decoration'}]);
        guestDescriptors.set('dist/grid.js', [{slot: 'data-grid.column-header.decoration'}]);

        guestResolvers.set('dist/col.js', (contexts) =>
            (contexts as ColumnDecorationContext[]).map(({column}) =>
                column.comment
                    ? {secondaryText: column.comment, badge: column.is_pk ? 'PK' : undefined}
                    : null,
            ),
        );
        guestResolvers.set('dist/grid.js', (contexts) =>
            (contexts as ColumnDecorationContext[]).map(({column}) =>
                column.comment
                    ? {secondaryText: `HDR:${column.comment}`, badge: 'DOC', tooltip: 'extra tip'}
                    : null,
            ),
        );

        const ids = await loadPluginDecorations(
            createManifest('col-decorator', [
                {
                    slot: 'explorer.column.decoration',
                    module: 'dist/col.js',
                    driver: 'mysql',
                    api_version: '0.4.4',
                },
                {
                    slot: 'data-grid.column-header.decoration',
                    module: 'dist/grid.js',
                    driver: 'mysql',
                    api_version: '0.4.4',
                },
            ]),
        );
        expect(ids).toHaveLength(2);
        expect(hasColumnDecorationProviders('explorer.column.decoration', 'mysql')).toBe(true);
        expect(hasColumnDecorationProviders('explorer.column.decoration', 'postgres')).toBe(false);
        expect(hasColumnDecorationProviders('data-grid.column-header.decoration', 'mysql')).toBe(
            true,
        );

        const scope = {
            connectionId: 'c1',
            driver: 'mysql',
            schema: 'shop',
            database: null,
            tableName: 'orders',
        };
        const cols = [
            {
                name: 'id',
                data_type: 'bigint',
                is_pk: true,
                is_nullable: false,
                comment: 'Order ID',
            },
            {
                name: 'notes',
                data_type: 'text',
                is_pk: false,
                is_nullable: true,
                comment: null,
            },
        ];

        const colMap = await resolveColumnDecorations('explorer.column.decoration', scope, cols);
        expect(colMap.get('id')).toEqual({secondaryText: 'Order ID', badge: 'PK'});
        expect(colMap.has('notes')).toBe(false);

        const gridMap = await resolveColumnDecorations(
            'data-grid.column-header.decoration',
            scope,
            cols,
        );
        expect(gridMap.get('id')).toEqual({
            secondaryText: 'HDR:Order ID',
            badge: 'DOC',
            tooltip: 'extra tip',
        });

        // Second call hits cache with no extra RPC calls.
        const callsBefore = rpcCalls.filter((c) => c.method === 'decoration.resolve').length;
        const cached = await resolveColumnDecorations('explorer.column.decoration', scope, cols);
        expect(cached.get('id')).toEqual({secondaryText: 'Order ID', badge: 'PK'});
        expect(rpcCalls.filter((c) => c.method === 'decoration.resolve').length).toBe(callsBefore);

        disposePluginDecorations(ids);
    });
});
