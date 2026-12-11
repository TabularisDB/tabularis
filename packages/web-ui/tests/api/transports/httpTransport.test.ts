import {afterEach, describe, expect, it, vi} from 'vitest';
import {TabularisClientError} from '@/api/errors';
import {HttpTransport, type WebSocketLike} from '@/api/transports/httpTransport';

const SESSION = {
    apiVersion: 'v1',
    serverVersion: '0.20.0',
    serverBuild: {
        target: 'linux-x86_64',
        profile: 'release',
        commit: 'abc1234',
    },
    authenticated: true,
    csrfToken: 'csrf-token',
    access: {
        remote: false,
        authorizationLevel: 'local-admin',
        highRiskCapabilities: true,
    },
    capabilities: {
        rpc: true,
        events: true,
        uploads: false,
        downloads: false,
        pluginAssets: false,
        mcpHostConfiguration: true,
        serverFileBrowser: false,
        nativeUpdater: false,
    },
    queryResponsePolicy: {
        maxRowsPerPage: 10_000,
        maxResponseBytes: 16_777_216,
        streaming: false,
    },
};

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {'content-type': 'application/json'},
    });
}

class FakeWebSocket implements WebSocketLike {
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    readonly sent: string[] = [];
    acknowledgeSubscriptions = true;

    send(data: string): void {
        this.sent.push(data);
        const message = JSON.parse(data) as {type: string; events: string[]};
        if (this.acknowledgeSubscriptions && message.type === 'subscribe') {
            this.message({type: 'subscribed', events: message.events, replayed: 0});
        }
    }

    close(): void {
        this.readyState = 3;
    }

    open(): void {
        this.readyState = 1;
        this.onopen?.(new Event('open'));
    }

    message(value: unknown): void {
        this.onmessage?.(new MessageEvent('message', {data: JSON.stringify(value)}));
    }

    disconnect(): void {
        this.readyState = 3;
        this.onclose?.(new CloseEvent('close'));
    }
}

describe('HttpTransport', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it.each(['/tabularis', '/tools/database/'])(
        'keeps session, RPC, transfer, plugin and event URLs under %s',
        async (mount) => {
            const prefix = mount.replace(/\/$/, '');
            const session = {
                ...SESSION,
                capabilities: {
                    ...SESSION.capabilities,
                    uploads: true,
                    downloads: true,
                    pluginAssets: true,
                },
            };
            const fetchRequest = vi
                .fn<typeof fetch>()
                .mockResolvedValueOnce(jsonResponse(session))
                .mockResolvedValueOnce(jsonResponse({ok: true, data: true}))
                .mockResolvedValueOnce(new Response('plugin'))
                .mockResolvedValueOnce(new Response('download'));
            const socket = new FakeWebSocket();
            const createSocket = vi.fn(() => socket);
            const transport = new HttpTransport({
                baseUrl: `https://db.example.com${mount}`,
                fetch: fetchRequest,
                createWebSocket: createSocket,
            });
            await transport.initialize();
            await transport.call('is_debug_mode', undefined);
            await transport.readPluginAsset('driver', 'ui/index.js');
            await transport.consumeDownload('file-token');
            expect(transport.uploadedBlobUrl('blob-token')).toBe(
                `https://db.example.com${prefix}/api/v1/uploads/blobs/blob-token`,
            );
            const subscribed = transport.subscribe('connection-health-failed', vi.fn());
            await Promise.resolve();
            socket.open();
            const unsubscribe = await subscribed;
            expect(fetchRequest.mock.calls.map(([url]) => url)).toEqual([
                `https://db.example.com${prefix}/api/v1/session`,
                `https://db.example.com${prefix}/api/v1/rpc/is_debug_mode`,
                `https://db.example.com${prefix}/api/v1/assets/plugins/driver/ui/index.js`,
                `https://db.example.com${prefix}/api/v1/downloads/file-token`,
            ]);
            expect(createSocket).toHaveBeenCalledWith(
                `wss://db.example.com${prefix}/api/v1/events`,
            );
            unsubscribe();
        },
    );

    it('uses the configured build prefix when no transport URL is supplied', async () => {
        vi.stubEnv('BASE_URL', '/tools/database/');
        try {
            const fetchRequest = vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse(SESSION));
            const transport = new HttpTransport({fetch: fetchRequest});
            await transport.initialize();
            expect(fetchRequest.mock.calls[0]?.[0]).toBe(
                `${window.location.origin}/tools/database/api/v1/session`,
            );
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('recognizes a login redirect under the mount path', async () => {
        const response = new Response('<html>login</html>', {
            headers: {'content-type': 'text/html'},
        });
        Object.defineProperties(response, {
            redirected: {value: true},
            url: {value: 'https://db.example.com/tools/database/login'},
        });
        const openLogin = vi.fn();
        const transport = new HttpTransport({
            baseUrl: 'https://db.example.com/tools/database/',
            fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(response),
            openLogin,
        });
        await expect(transport.initialize()).rejects.toMatchObject({code: 'LOGIN_REQUIRED'});
        expect(openLogin).toHaveBeenCalledWith('https://db.example.com/tools/database/login');
    });

    it('bootstraps one cookie-backed session and performs typed RPC calls', async () => {
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(SESSION))
            .mockResolvedValueOnce(jsonResponse({ok: true, data: true}));
        const transport = new HttpTransport({
            baseUrl: 'http://127.0.0.1:8080',
            fetch: fetchRequest,
        });

        await expect(transport.initialize()).resolves.toEqual(SESSION);
        await expect(
            transport.call('is_debug_mode', undefined, {
                requestId: 'request-1',
                deadlineMs: 1500,
                cancellationId: 'startup-debug',
            }),
        ).resolves.toBe(true);

        expect(fetchRequest).toHaveBeenCalledTimes(2);
        expect(fetchRequest.mock.calls[0]).toEqual([
            'http://127.0.0.1:8080/api/v1/session',
            expect.objectContaining({credentials: 'same-origin', cache: 'no-store'}),
        ]);
        const [rpcUrl, rpcInit] = fetchRequest.mock.calls[1];
        const headers = new Headers(rpcInit?.headers);
        expect(rpcUrl).toBe('http://127.0.0.1:8080/api/v1/rpc/is_debug_mode');
        expect(rpcInit?.body).toBe('null');
        expect(headers.get('content-type')).toBe('application/json');
        expect(headers.get('x-tabularis-csrf')).toBe('csrf-token');
        expect(headers.get('x-tabularis-window-id')).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
        expect(headers.get('x-request-id')).toBe('request-1');
        expect(headers.get('x-tabularis-deadline-ms')).toBe('1500');
        expect(headers.get('x-tabularis-cancellation-id')).toBe('startup-debug');
    });

    it('rejects a browser session that advertises native binary updates', async () => {
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(
                jsonResponse({
                    ...SESSION,
                    capabilities: {...SESSION.capabilities, nativeUpdater: true},
                }),
            ),
        });

        await expect(transport.initialize()).rejects.toMatchObject({
            code: 'INVALID_SESSION_RESPONSE',
        });
    });

    it('rejects an unknown remote authorization policy', async () => {
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(
                jsonResponse({
                    ...SESSION,
                    access: {...SESSION.access, authorizationLevel: 'super-admin'},
                }),
            ),
        });

        await expect(transport.initialize()).rejects.toMatchObject({
            code: 'INVALID_SESSION_RESPONSE',
        });
    });

    it('loads authenticated plugin assets when advertised by the server', async () => {
        const pluginSession = {
            ...SESSION,
            capabilities: {...SESSION.capabilities, pluginAssets: true},
        };
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(pluginSession))
            .mockResolvedValueOnce(
                new Response('window.pluginLoaded = true;', {
                    headers: {'content-type': 'text/javascript'},
                }),
            );
        const transport = new HttpTransport({
            baseUrl: 'http://127.0.0.1:8080',
            fetch: fetchRequest,
        });

        await expect(transport.readPluginAsset('my plugin', 'ui/dist/index.js')).resolves.toBe(
            'window.pluginLoaded = true;',
        );

        expect(fetchRequest.mock.calls[1]?.[0]).toBe(
            'http://127.0.0.1:8080/api/v1/assets/plugins/my%20plugin/ui/dist/index.js',
        );
        expect(fetchRequest.mock.calls[1]?.[1]).toEqual(
            expect.objectContaining({method: 'GET', credentials: 'same-origin'}),
        );
    });

    it('rejects plugin asset reads when the capability is unavailable', async () => {
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse(SESSION)),
        });

        await expect(transport.readPluginAsset('plugin', 'ui/index.js')).rejects.toMatchObject({
            code: 'PLUGIN_ASSETS_UNAVAILABLE',
        });
    });

    it('uploads connection icons with the authenticated session', async () => {
        const uploadSession = {
            ...SESSION,
            capabilities: {...SESSION.capabilities, uploads: true},
        };
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(uploadSession))
            .mockResolvedValueOnce(jsonResponse({token: 'opaque-upload-token'}, 201));
        const transport = new HttpTransport({
            baseUrl: 'http://127.0.0.1:8080',
            fetch: fetchRequest,
        });
        const icon = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
            type: 'image/png',
        });

        await expect(transport.uploadConnectionIcon(icon)).resolves.toBe('opaque-upload-token');

        const [url, request] = fetchRequest.mock.calls[1];
        const headers = new Headers(request?.headers);
        expect(url).toBe('http://127.0.0.1:8080/api/v1/uploads/connection-icons');
        expect(request?.body).toBe(icon);
        expect(headers.get('content-type')).toBe('image/png');
        expect(headers.get('x-tabularis-csrf')).toBe('csrf-token');
    });

    it('streams purpose-bound generic uploads and consumes token downloads', async () => {
        const transferSession = {
            ...SESSION,
            capabilities: {
                ...SESSION.capabilities,
                uploads: true,
                downloads: true,
            },
        };
        const metadata = {
            token: 'opaque-file-token',
            fileName: 'report.csv',
            mimeType: 'text/csv',
            size: 7,
            expiresAt: '2026-08-22T05:30:00Z',
        };
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(transferSession))
            .mockResolvedValueOnce(jsonResponse(metadata, 201))
            .mockResolvedValueOnce(
                new Response('a,b\n1,2', {headers: {'content-type': 'text/csv'}}),
            );
        const transport = new HttpTransport({
            baseUrl: 'http://127.0.0.1:8080',
            fetch: fetchRequest,
        });
        const contents = new Blob(['a,b\n1,2'], {type: 'text/csv'});

        await expect(
            transport.uploadFile({
                contents,
                fileName: '../report.csv',
                purpose: 'connection-import',
            }),
        ).resolves.toEqual(metadata);
        await expect(
            transport.consumeDownload('opaque-file-token').then((file) => file.text()),
        ).resolves.toBe('a,b\n1,2');

        const [uploadUrl, uploadRequest] = fetchRequest.mock.calls[1];
        const uploadHeaders = new Headers(uploadRequest?.headers);
        expect(uploadUrl).toBe('http://127.0.0.1:8080/api/v1/uploads');
        expect(uploadRequest?.body).toBe(contents);
        expect(uploadHeaders.get('x-tabularis-file-name')).toBe('..%2Freport.csv');
        expect(uploadHeaders.get('x-tabularis-purpose')).toBe('connection-import');
        const [downloadUrl] = fetchRequest.mock.calls[2];
        expect(downloadUrl).toBe('http://127.0.0.1:8080/api/v1/downloads/opaque-file-token');
    });

    it('hands generic downloads directly to the browser without buffering', async () => {
        const transferSession = {
            ...SESSION,
            capabilities: {...SESSION.capabilities, downloads: true},
        };
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(transferSession));
        const startDownload = vi.fn();
        const transport = new HttpTransport({
            baseUrl: 'http://127.0.0.1:8080',
            fetch: fetchRequest,
            startDownload,
        });

        await expect(transport.requestDownload('opaque file token')).resolves.toBeUndefined();

        expect(startDownload).toHaveBeenCalledWith(
            'http://127.0.0.1:8080/api/v1/downloads/opaque%20file%20token',
        );
        expect(fetchRequest).toHaveBeenCalledTimes(1);
    });

    it('uploads BLOBs and consumes single-use downloads with the authenticated session', async () => {
        const transferSession = {
            ...SESSION,
            capabilities: {
                ...SESSION.capabilities,
                uploads: true,
                downloads: true,
            },
        };
        const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(transferSession))
            .mockResolvedValueOnce(
                jsonResponse(
                    {
                        value: 'BLOB_UPLOAD_REF:4:image/png:00000000-0000-4000-8000-000000000000',
                    },
                    201,
                ),
            )
            .mockResolvedValueOnce(
                new Response(bytes, {
                    headers: {'content-type': 'image/png'},
                }),
            )
            .mockResolvedValueOnce(
                new Response(bytes, {
                    headers: {'content-type': 'image/png'},
                }),
            );
        const transport = new HttpTransport({
            baseUrl: 'http://127.0.0.1:8080',
            fetch: fetchRequest,
        });
        const file = new Blob([bytes], {type: 'image/png'});

        await expect(transport.uploadBlob(file)).resolves.toBe(
            'BLOB_UPLOAD_REF:4:image/png:00000000-0000-4000-8000-000000000000',
        );
        expect(transport.uploadedBlobUrl('00000000-0000-4000-8000-000000000000')).toBe(
            'http://127.0.0.1:8080/api/v1/uploads/blobs/00000000-0000-4000-8000-000000000000',
        );
        const uploaded = await transport.readUploadedBlob('00000000-0000-4000-8000-000000000000');
        expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(bytes);
        const downloaded = await transport.consumeBlobDownload(
            '11111111-1111-4111-8111-111111111111',
        );
        expect(downloaded.type).toBe('image/png');
        expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(bytes);

        const [uploadUrl, uploadRequest] = fetchRequest.mock.calls[1];
        expect(uploadUrl).toBe('http://127.0.0.1:8080/api/v1/uploads/blobs');
        expect(uploadRequest?.body).toBe(file);
        const [uploadReadUrl, uploadReadRequest] = fetchRequest.mock.calls[2];
        expect(uploadReadUrl).toBe(
            'http://127.0.0.1:8080/api/v1/uploads/blobs/00000000-0000-4000-8000-000000000000',
        );
        expect(uploadReadRequest).toEqual(
            expect.objectContaining({method: 'GET', credentials: 'same-origin'}),
        );
        const [downloadUrl, downloadRequest] = fetchRequest.mock.calls[3];
        expect(downloadUrl).toBe(
            'http://127.0.0.1:8080/api/v1/downloads/11111111-1111-4111-8111-111111111111',
        );
        expect(downloadRequest).toEqual(
            expect.objectContaining({method: 'GET', credentials: 'same-origin'}),
        );
    });

    it('normalizes RPC envelopes and network failures', async () => {
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(SESSION))
            .mockResolvedValueOnce(
                jsonResponse(
                    {
                        ok: false,
                        error: {
                            code: 'QUERY_CANCELLATION_FAILED',
                            message: 'No active query',
                            details: {connectionId: 'connection-1'},
                            requestId: 'request-server',
                        },
                    },
                    409,
                ),
            )
            .mockRejectedValueOnce(new TypeError('Failed to fetch'));
        const transport = new HttpTransport({fetch: fetchRequest});

        const rpcError = await transport
            .call('cancel_query', {connectionId: 'connection-1'})
            .catch((error: unknown) => error);
        expect(rpcError).toBeInstanceOf(TabularisClientError);
        expect(rpcError).toMatchObject({
            code: 'QUERY_CANCELLATION_FAILED',
            message: 'No active query',
            details: {connectionId: 'connection-1'},
            requestId: 'request-server',
        });

        const networkError = await transport
            .call('is_debug_mode', undefined, {requestId: 'request-network'})
            .catch((error: unknown) => error);
        expect(networkError).toMatchObject({
            code: 'NETWORK_ERROR',
            message: 'Failed to fetch',
            requestId: 'request-network',
        });
    });

    it('renews a rejected session and sends the next call with the new CSRF token', async () => {
        const renewed = {...SESSION, csrfToken: 'renewed-csrf'};
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(SESSION))
            .mockResolvedValueOnce(new Response(null, {status: 401}))
            .mockResolvedValueOnce(jsonResponse(renewed))
            .mockResolvedValueOnce(jsonResponse({ok: true, data: false}));
        const openLogin = vi.fn();
        const transport = new HttpTransport({fetch: fetchRequest, openLogin});

        await expect(transport.call('is_debug_mode', undefined)).rejects.toMatchObject({
            code: 'SESSION_EXPIRED',
        });
        await expect(transport.call('is_debug_mode', undefined)).resolves.toBe(false);
        const lastHeaders = new Headers(fetchRequest.mock.calls[3][1]?.headers);
        expect(lastHeaders.get('x-tabularis-csrf')).toBe('renewed-csrf');
        expect(openLogin).not.toHaveBeenCalled();
    });

    it('treats an empty 403 as a stale CSRF token but keeps JSON 403 errors', async () => {
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(SESSION))
            .mockResolvedValueOnce(
                jsonResponse(
                    {
                        ok: false,
                        error: {
                            code: 'FORBIDDEN',
                            message: 'Denied',
                            details: null,
                            requestId: 'r',
                        },
                    },
                    403,
                ),
            )
            .mockResolvedValueOnce(new Response(null, {status: 403}))
            .mockResolvedValueOnce(jsonResponse(SESSION));
        const transport = new HttpTransport({fetch: fetchRequest});

        await expect(transport.call('is_debug_mode', undefined)).rejects.toMatchObject({
            code: 'FORBIDDEN',
        });
        await expect(transport.call('is_debug_mode', undefined)).rejects.toMatchObject({
            code: 'SESSION_EXPIRED',
        });
        expect(fetchRequest).toHaveBeenCalledTimes(4);
    });

    it('sends the browser to the login form when a password session expired', async () => {
        const loginPage = new Response('<html></html>', {
            status: 200,
            headers: {'content-type': 'text/html'},
        });
        Object.defineProperty(loginPage, 'redirected', {value: true});
        Object.defineProperty(loginPage, 'url', {value: 'http://localhost/login'});
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(SESSION))
            .mockResolvedValueOnce(new Response(null, {status: 401}))
            .mockResolvedValueOnce(loginPage);
        const openLogin = vi.fn();
        const transport = new HttpTransport({
            baseUrl: 'http://localhost',
            fetch: fetchRequest,
            openLogin,
        });

        await expect(transport.call('is_debug_mode', undefined)).rejects.toMatchObject({
            code: 'LOGIN_REQUIRED',
        });
        expect(openLogin).toHaveBeenCalledWith('http://localhost/login');
    });

    it.each(['file', 'icon', 'blob'] as const)(
        'renews an expired %s upload session without retrying the upload',
        async (kind) => {
            const session = {...SESSION, capabilities: {...SESSION.capabilities, uploads: true}};
            const fetchRequest = vi
                .fn<typeof fetch>()
                .mockResolvedValueOnce(jsonResponse(session))
                .mockResolvedValueOnce(new Response(null, {status: 401}))
                .mockResolvedValueOnce(jsonResponse({...session, csrfToken: 'fresh-csrf'}));
            const transport = new HttpTransport({fetch: fetchRequest});
            const file = new Blob(['{}']);
            const upload =
                kind === 'file'
                    ? transport.uploadFile({
                          fileName: 'notebook.json',
                          purpose: 'notebook-import',
                          contents: file,
                      })
                    : kind === 'icon'
                      ? transport.uploadConnectionIcon(file)
                      : transport.uploadBlob(file);
            await expect(upload).rejects.toMatchObject({code: 'SESSION_EXPIRED'});
            expect((await transport.initialize()).csrfToken).toBe('fresh-csrf');
            expect(fetchRequest).toHaveBeenCalledTimes(3);
        },
    );

    it('redirects an expired download session to password login instead of returning HTML', async () => {
        const session = {...SESSION, capabilities: {...SESSION.capabilities, downloads: true}};
        const loginPage = () => {
            const response = new Response('<html>Login</html>', {
                headers: {'content-type': 'text/html'},
            });
            Object.defineProperties(response, {
                redirected: {value: true},
                url: {value: 'http://localhost/login'},
            });
            return response;
        };
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(session))
            .mockResolvedValueOnce(loginPage())
            .mockResolvedValueOnce(loginPage());
        const openLogin = vi.fn();
        const transport = new HttpTransport({
            baseUrl: 'http://localhost',
            fetch: fetchRequest,
            openLogin,
        });
        await expect(transport.consumeDownload('expired-token')).rejects.toMatchObject({
            code: 'LOGIN_REQUIRED',
        });
        expect(openLogin).toHaveBeenCalledWith('http://localhost/login');
    });

    it('accepts new event sequences after a server restart without an RPC call', async () => {
        vi.useFakeTimers();
        const sockets: FakeWebSocket[] = [];
        let negotiations = 0;
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockImplementation(async () =>
                jsonResponse({
                    ...SESSION,
                    csrfToken: `csrf-${++negotiations}`,
                }),
            ),
            reconnectDelayMs: 100,
            createWebSocket: () => {
                const socket = new FakeWebSocket();
                sockets.push(socket);
                return socket;
            },
        });
        const handler = vi.fn();
        await transport.initialize();
        const subscribed = transport.subscribe('connection-health-failed', handler);
        await Promise.resolve();
        sockets[0].open();
        const unsubscribe = await subscribed;
        const event = {
            type: 'event',
            event: 'connection-health-failed',
            payload: {connectionId: 'one', error: 'offline'},
        };
        sockets[0].message({...event, sequence: 100});
        sockets[0].disconnect();
        await vi.advanceTimersByTimeAsync(100);
        sockets[1].open();
        sockets[1].message({...event, sequence: 1});
        expect(handler).toHaveBeenCalledTimes(2);
        expect((await transport.initialize()).csrfToken).toBe('csrf-2');
        unsubscribe();
    });

    it('does not reopen a socket when all handlers leave during session refresh', async () => {
        vi.useFakeTimers();
        const sockets: FakeWebSocket[] = [];
        let finishRefresh!: (response: Response) => void;
        const refresh = new Promise<Response>((resolve) => {
            finishRefresh = resolve;
        });
        const transport = new HttpTransport({
            fetch: vi
                .fn<typeof fetch>()
                .mockResolvedValueOnce(jsonResponse(SESSION))
                .mockReturnValueOnce(refresh),
            reconnectDelayMs: 100,
            createWebSocket: () => {
                const socket = new FakeWebSocket();
                sockets.push(socket);
                return socket;
            },
        });
        await transport.initialize();
        const subscribed = transport.subscribe('connection-health-failed', vi.fn());
        await Promise.resolve();
        sockets[0].open();
        const unsubscribe = await subscribed;
        sockets[0].disconnect();
        await vi.advanceTimersByTimeAsync(100);
        unsubscribe();
        finishRefresh(jsonResponse(SESSION));
        await vi.advanceTimersByTimeAsync(0);
        expect(sockets).toHaveLength(1);
    });

    it('uses the same RPC path for tracked unmigrated commands', async () => {
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockResolvedValueOnce(jsonResponse(SESSION))
            .mockResolvedValueOnce(jsonResponse({ok: true, data: {value: 1}}));
        const transport = new HttpTransport({
            baseUrl: 'http://127.0.0.1:8080',
            fetch: fetchRequest,
        });

        await expect(
            transport.callUnmigrated(
                'legacy_command',
                {enabled: true},
                {
                    task: 'WEB-050',
                    callSite: 'src/example.ts:1',
                    reason: 'Awaiting command migration',
                },
            ),
        ).resolves.toEqual({value: 1});

        expect(fetchRequest.mock.calls[1]?.[0]).toBe(
            'http://127.0.0.1:8080/api/v1/rpc/legacy_command',
        );
    });

    it('rejects restricted SSH and AI subscriptions individually while retaining database events across reconnect', async () => {
        vi.useFakeTimers();
        const sockets: FakeWebSocket[] = [];
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockImplementation(async () =>
                jsonResponse({
                    ...SESSION,
                    access: {
                        remote: true,
                        authorizationLevel: 'database',
                        highRiskCapabilities: false,
                    },
                }),
            ),
            createWebSocket: () => {
                const socket = new FakeWebSocket();
                sockets.push(socket);
                return socket;
            },
            reconnectDelayMs: 100,
        });
        await transport.initialize();
        const health = vi.fn();
        const transaction = vi.fn();
        const subscriptions = Promise.allSettled([
            transport.subscribe('ssh-askpass://request', vi.fn()),
            transport.subscribe('connection-health-failed', health),
            transport.subscribe('ai://activity', vi.fn()),
            transport.subscribe('session-transaction-state', transaction),
        ]);
        await Promise.resolve();
        sockets[0].open();
        const results = await subscriptions;
        expect(results.map((result) => result.status)).toEqual([
            'rejected',
            'fulfilled',
            'rejected',
            'fulfilled',
        ]);
        expect(results[0]).toMatchObject({reason: {code: 'EVENT_FORBIDDEN'}});
        expect(JSON.parse(sockets[0].sent[0])).toEqual({
            type: 'subscribe',
            events: ['connection-health-failed', 'session-transaction-state'],
        });
        sockets[0].message({
            type: 'event',
            event: 'connection-health-failed',
            sequence: 1,
            payload: {connectionId: 'a', error: 'offline'},
        });
        expect(health).toHaveBeenCalledWith({connectionId: 'a', error: 'offline'});
        sockets[0].disconnect();
        await vi.advanceTimersByTimeAsync(100);
        sockets[1].open();
        expect(JSON.parse(sockets[1].sent[0])).toEqual({
            type: 'subscribe',
            events: ['connection-health-failed', 'session-transaction-state'],
            since: 1,
        });
        sockets[1].message({
            type: 'event',
            event: 'session-transaction-state',
            sequence: 2,
            payload: {session_id: 'tab-a', in_transaction: true},
        });
        expect(transaction).toHaveBeenCalledWith({session_id: 'tab-a', in_transaction: true});
        results.forEach((result) => {
            if (result.status === 'fulfilled') result.value();
        });
    });

    it('rejects a subscription when the server sends a protocol error', async () => {
        const socket = new FakeWebSocket();
        socket.acknowledgeSubscriptions = false;
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(SESSION)),
            createWebSocket: () => socket,
        });
        await transport.initialize();
        const subscription = transport.subscribe('query-status', vi.fn());
        const rejected = expect(subscription).rejects.toMatchObject({
            code: 'EVENT_SUBSCRIPTION_FAILED',
            message: 'Subscription denied',
        });
        await Promise.resolve();
        socket.open();
        socket.message({
            type: 'error',
            code: 'EVENT_SUBSCRIPTION_FAILED',
            message: 'Subscription denied',
        });
        await rejected;
        expect(socket.readyState).toBe(3);
    });

    it('keeps established subscriptions usable after a later subscription is rejected', async () => {
        const socket = new FakeWebSocket();
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(SESSION)),
            createWebSocket: () => socket,
        });
        await transport.initialize();
        const health = vi.fn();
        const first = transport.subscribe('connection-health-failed', health);
        await Promise.resolve();
        socket.open();
        const unsubscribe = await first;

        socket.acknowledgeSubscriptions = false;
        const second = transport.subscribe('query-status', vi.fn());
        const rejected = expect(second).rejects.toMatchObject({code: 'EVENT_SUBSCRIPTION_FAILED'});
        await Promise.resolve();
        await Promise.resolve();
        socket.message({type: 'error', code: 'EVENT_SUBSCRIPTION_FAILED', message: 'Denied'});
        await rejected;
        socket.message({
            type: 'event',
            event: 'connection-health-failed',
            sequence: 1,
            payload: {connectionId: 'a', error: 'offline'},
        });
        expect(health).toHaveBeenCalledWith({connectionId: 'a', error: 'offline'});
        expect(socket.readyState).toBe(1);

        socket.acknowledgeSubscriptions = true;
        const retry = await transport.subscribe('query-status', vi.fn());
        retry();
        unsubscribe();
    });

    it('rejects pending subscriptions if the socket closes before acknowledgment', async () => {
        const socket = new FakeWebSocket();
        socket.acknowledgeSubscriptions = false;
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(SESSION)),
            createWebSocket: () => socket,
        });
        await transport.initialize();
        const subscription = transport.subscribe('query-status', vi.fn());
        const rejected = expect(subscription).rejects.toMatchObject({
            code: 'EVENT_CONNECTION_FAILED',
        });
        await Promise.resolve();
        socket.open();
        socket.disconnect();
        await rejected;
    });

    it('ignores the close of a socket that a new subscription already replaced', async () => {
        const sockets: FakeWebSocket[] = [];
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(SESSION)),
            createWebSocket: () => {
                const socket = new FakeWebSocket();
                sockets.push(socket);
                return socket;
            },
        });
        await transport.initialize();

        const first = transport.subscribe('connection-health-failed', vi.fn());
        await Promise.resolve();
        sockets[0].open();
        (await first)();

        // The page remounts before the old socket reports its close.
        const handler = vi.fn();
        const second = transport.subscribe('connection-health-failed', handler);
        await Promise.resolve();
        expect(sockets).toHaveLength(2);
        sockets[0].disconnect();
        sockets[1].open();
        await expect(second).resolves.toBeTypeOf('function');

        sockets[1].message({
            type: 'event',
            event: 'connection-health-failed',
            payload: {connectionId: 'connection-1', error: 'offline'},
            sequence: 1,
        });
        expect(handler).toHaveBeenCalledOnce();
    });

    it('does not reuse the connection attempt of a socket that was closed before opening', async () => {
        const sockets: FakeWebSocket[] = [];
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse(SESSION)),
            createWebSocket: () => {
                const socket = new FakeWebSocket();
                sockets.push(socket);
                return socket;
            },
        });
        await transport.initialize();

        const first = transport.subscribe('connection-health-failed', vi.fn());
        await Promise.resolve();
        sockets[0].open();
        (await first)();
        const second = transport.subscribe('connection-health-failed', vi.fn());
        await Promise.resolve();
        // The replaced socket fails before it ever opened.
        sockets[0].readyState = 0;
        sockets[0].onerror?.(new Event('error'));
        sockets[0].disconnect();
        sockets[1].open();
        await expect(second).resolves.toBeTypeOf('function');
    });

    it('subscribes, dispatches typed events, and replays after reconnect', async () => {
        vi.useFakeTimers();
        const fetchRequest = vi
            .fn<typeof fetch>()
            .mockImplementation(async () => jsonResponse(SESSION));
        const sockets: FakeWebSocket[] = [];
        const transport = new HttpTransport({
            baseUrl: 'http://127.0.0.1:8080',
            fetch: fetchRequest,
            createWebSocket: () => {
                const socket = new FakeWebSocket();
                sockets.push(socket);
                return socket;
            },
            reconnectDelayMs: 100,
            maxReconnectDelayMs: 100,
        });
        const handler = vi.fn();

        await transport.initialize();
        const subscription = transport.subscribe('connection-health-failed', handler);
        await Promise.resolve();
        expect(sockets).toHaveLength(1);
        sockets[0].open();
        const unsubscribe = await subscription;
        expect(JSON.parse(sockets[0].sent[0])).toEqual({
            type: 'subscribe',
            events: ['connection-health-failed'],
        });

        sockets[0].message({
            type: 'event',
            event: 'connection-health-failed',
            payload: {connectionId: 'connection-1', error: 'offline'},
            sequence: 7,
        });
        expect(handler).toHaveBeenCalledWith({
            connectionId: 'connection-1',
            error: 'offline',
        });

        sockets[0].disconnect();
        await vi.advanceTimersByTimeAsync(100);
        expect(sockets).toHaveLength(2);
        sockets[1].open();
        expect(JSON.parse(sockets[1].sent[0])).toEqual({
            type: 'subscribe',
            events: ['connection-health-failed'],
            since: 7,
        });

        unsubscribe();
        expect(JSON.parse(sockets[1].sent[1])).toEqual({
            type: 'unsubscribe',
            events: ['connection-health-failed'],
        });
        expect(sockets[1].readyState).toBe(3);
    });

    it('restores active-operation event subscriptions after a browser refresh', async () => {
        const sockets: FakeWebSocket[] = [];
        const createTransport = () =>
            new HttpTransport({
                baseUrl: 'http://127.0.0.1:8080',
                fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse(SESSION)),
                createWebSocket: () => {
                    const socket = new FakeWebSocket();
                    sockets.push(socket);
                    return socket;
                },
            });

        const beforeRefresh = createTransport();
        await beforeRefresh.initialize();
        const firstSubscription = beforeRefresh.subscribe('query-status', vi.fn());
        await Promise.resolve();
        sockets[0].open();
        const unsubscribeBeforeRefresh = await firstSubscription;
        unsubscribeBeforeRefresh();

        const afterRefresh = createTransport();
        const refreshedHandler = vi.fn();
        await afterRefresh.initialize();
        const refreshedSubscription = afterRefresh.subscribe('query-status', refreshedHandler);
        await Promise.resolve();
        sockets[1].open();
        const unsubscribeAfterRefresh = await refreshedSubscription;
        expect(JSON.parse(sockets[1].sent[0])).toEqual({
            type: 'subscribe',
            events: ['query-status'],
        });

        sockets[1].message({
            type: 'event',
            event: 'query-status',
            payload: {
                requestId: 'request-active',
                connectionId: 'connection-1',
                status: 'completed',
            },
            sequence: 9,
        });
        expect(refreshedHandler).toHaveBeenCalledWith({
            requestId: 'request-active',
            connectionId: 'connection-1',
            status: 'completed',
        });

        unsubscribeAfterRefresh();
    });

    it('rejects browser-side event emission explicitly', async () => {
        const transport = new HttpTransport({
            fetch: vi.fn<typeof fetch>().mockResolvedValueOnce(jsonResponse(SESSION)),
        });

        const error = await transport
            .emit('connections:active-changed', ['connection-1'])
            .catch((caught: unknown) => caught);

        expect(error).toMatchObject({
            code: 'EVENT_EMIT_UNSUPPORTED',
            message: 'Browser clients cannot publish application events',
        });
    });
});
