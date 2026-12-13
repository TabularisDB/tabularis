import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
    disposePluginDecorations,
    EMPTY_TABLE_DECORATIONS,
    getDecorationRegistryRevision,
    loadPluginDecorations,
    resolveTableDecorations,
    sanitizeDecorationResult,
} from '../../src/utils/pluginDecorationLoader';
import type {PluginManifest, UIExtensionManifestEntry} from '../../src/types/plugins';
import type {TableDecorationContext} from '../../src/types/pluginDecorations';

type ResolverFn = (contexts: TableDecorationContext[]) => unknown[] | Promise<unknown[]>;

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

vi.mock('../../src/plugins/sandbox/connectFrame', () => ({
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
                    return await resolver(args[1] as TableDecorationContext[]);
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
});
