import {useEffect, useReducer, useState} from 'react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {act, render, waitFor} from '@testing-library/react';
import {MemoryRouter, useLocation, useNavigate} from 'react-router-dom';
import type {EditorRequest} from '@/types/editorRequests';

const mocks = vi.hoisted(() => ({
    call: vi.fn(),
    subscribe: vi.fn(),
    connect: vi.fn(),
    switchConnection: vi.fn(),
    loadConnections: vi.fn(),
    open: [] as string[],
    connecting: [] as string[],
    active: null as string | null,
    setActive: (() => undefined) as (id: string) => void,
    rerender: (() => undefined) as () => void,
    environment: 'tauri' as 'tauri' | 'browser',
    pending: [] as unknown[],
    layout: {
        splitView: null as {connectionIds: string[]} | null,
        isSplitVisible: false,
        hideSplitView: vi.fn(),
        setExplorerConnectionId: vi.fn(),
    },
    notify: (() => undefined) as () => void,
}));

const client = {call: mocks.call, subscribe: mocks.subscribe};
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({negotiation: {environment: mocks.environment}}),
}));
vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => mocks.layout,
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: mocks.active,
        connect: mocks.connect,
        switchConnection: mocks.switchConnection,
        loadConnections: mocks.loadConnections,
        getConnectionData: (id: string) =>
            mocks.open.includes(id)
                ? {isConnected: true, isConnecting: false}
                : mocks.connecting.includes(id)
                  ? {isConnected: false, isConnecting: true}
                  : undefined,
    }),
}));

import {useEditorRequests} from '@/hooks/useEditorRequests';
import {confirmEditorRequest, editorRequestStep, takeEditorRequest} from '@/utils/editorRequests';

let location: ReturnType<typeof useLocation>;
let navigate: ReturnType<typeof useNavigate>;

/** Like `ConnectionEditorRoute`: follows the active connection, without state. */
function EditorRoute({active}: {active: string | null}) {
    const {pathname} = useLocation();
    const go = useNavigate();
    useEffect(() => {
        const route = `/connections/${active}/editor`;
        if (active && pathname !== '/' && pathname !== route) void go(route, {replace: true});
    }, [active, go, pathname]);
    return null;
}

function Harness() {
    const [active, setActive] = useState(mocks.active);
    mocks.active = active;
    mocks.setActive = setActive;
    const [, render] = useReducer((count: number) => count + 1, 0);
    mocks.rerender = render;
    location = useLocation();
    navigate = useNavigate();
    useEditorRequests();
    return <EditorRoute active={active} />;
}

const show = () =>
    render(
        <MemoryRouter>
            <Harness />
        </MemoryRouter>,
    );

const request = (overrides: Partial<EditorRequest> = {}): EditorRequest => ({
    id: 'r1',
    connectionId: 'c1',
    query: 'SELECT 1',
    run: true,
    readOnly: true,
    remainingMs: 50_000,
    ...overrides,
});

/** What the editor does once it has opened the tab. */
const consume = () =>
    act(async () => {
        const {requestId} = location.state as {requestId: string};
        await navigate(location.pathname, {replace: true, state: {}});
        confirmEditorRequest(requestId);
    });

const answers = () =>
    mocks.call.mock.calls.filter(([name]) => name === 'complete_editor_request').map(([, a]) => a);

describe('useEditorRequests', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.open = [];
        mocks.connecting = [];
        mocks.active = null;
        mocks.pending = [];
        mocks.environment = 'tauri';
        mocks.layout.splitView = null;
        mocks.layout.isSplitVisible = false;
        mocks.connect.mockImplementation(async (id: string) => {
            mocks.open.push(id);
            mocks.setActive(id);
        });
        mocks.switchConnection.mockImplementation((id: string) => mocks.setActive(id));
        mocks.loadConnections.mockResolvedValue(undefined);
        mocks.call.mockImplementation(async (name: string) =>
            name === 'claim_editor_requests' ? mocks.pending.splice(0) : undefined,
        );
        mocks.subscribe.mockImplementation(async (_event: string, handler: () => void) => {
            mocks.notify = handler;
            return () => undefined;
        });
    });

    it('connects first, then opens the query and answers once the editor took it', async () => {
        mocks.pending = [request({title: 'Check', database: 'sales'})];
        show();

        await waitFor(() => expect(location.pathname).toBe('/connections/c1/editor'));
        expect(mocks.connect).toHaveBeenCalledWith('c1');
        expect(location.state).toEqual({
            kind: 'console',
            requestId: 'r1',
            initialQuery: 'SELECT 1',
            targetConnectionId: 'c1',
            queryName: 'Check',
            database: 'sales',
            readOnlyRun: true,
        });
        expect(answers()).toEqual([]);

        await consume();
        expect(answers()).toEqual([{id: 'r1'}]);
        // Not sent again when the route changes.
        expect(location.state).toEqual({});
    });

    it('switches to a connection that is already open', async () => {
        mocks.open = ['c1'];
        mocks.pending = [request()];
        show();
        await waitFor(() => expect(mocks.switchConnection).toHaveBeenCalledWith('c1'));
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    it('keeps the query when it returns to a connection opened earlier', async () => {
        mocks.pending = [
            request(),
            request({id: 'r2', connectionId: 'c2'}),
            request({id: 'r3', query: 'SELECT 3'}),
        ];
        show();
        for (const path of ['c1', 'c2', 'c1']) {
            await waitFor(() => expect(location.pathname).toBe(`/connections/${path}/editor`));
            await waitFor(() => expect(location.state).toMatchObject({kind: 'console'}));
            if (answers().length === 2) {
                expect(location.state).toMatchObject({initialQuery: 'SELECT 3'});
            }
            await consume();
        }
        expect(answers()).toEqual([{id: 'r1'}, {id: 'r2'}, {id: 'r3'}]);
    });

    it('gives up on a connection that never opens and never opens the query later', async () => {
        vi.useFakeTimers();
        try {
            let connected: () => void = () => undefined;
            mocks.connect.mockImplementation(
                () => new Promise<void>((resolve) => (connected = resolve)),
            );
            mocks.pending = [request()];
            show();
            await act(async () => vi.advanceTimersByTimeAsync(50_000));
            expect(answers()).toEqual([{id: 'r1', error: expect.any(String)}]);

            await act(async () => {
                mocks.setActive('c1');
                connected();
            });
            expect(location.state).toBeNull();
            expect(answers()).toHaveLength(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('shows the query in its pane, or leaves a split view without the connection', async () => {
        mocks.layout.splitView = {connectionIds: ['c1', 'c2']};
        mocks.layout.isSplitVisible = true;
        mocks.pending = [request(), request({id: 'r2', connectionId: 'c3'})];
        show();
        await waitFor(() => expect(location.pathname).toBe('/connections/c1/editor'));
        expect(mocks.layout.setExplorerConnectionId).toHaveBeenCalledWith('c1');
        expect(mocks.layout.hideSplitView).not.toHaveBeenCalled();

        await consume();
        await waitFor(() => expect(location.pathname).toBe('/connections/c3/editor'));
        expect(mocks.layout.hideSplitView).toHaveBeenCalled();
    });

    it('sends the query again when another navigation replaced it before it opened', async () => {
        mocks.open = ['c2'];
        mocks.pending = [request()];
        show();
        await waitFor(() => expect(location.state).toMatchObject({requestId: 'r1'}));

        // What restoring the last session does while the editor is still loading.
        await act(async () => {
            mocks.setActive('c2');
            await navigate('/connections/c2/editor');
        });
        await waitFor(() => expect(location.pathname).toBe('/connections/c1/editor'));
        expect(location.state).toMatchObject({requestId: 'r1'});

        await consume();
        expect(answers()).toEqual([{id: 'r1'}]);
        expect(location.state).toEqual({});
    });

    it('does not run a query the backend did not clear', async () => {
        mocks.pending = [request({run: false})];
        show();
        await waitFor(() => expect(location.state).toMatchObject({preventAutoRun: true}));
    });

    it('reports a failed connection without opening anything', async () => {
        mocks.connect.mockRejectedValue(new Error('refused'));
        mocks.pending = [request()];
        show();
        await waitFor(() => expect(answers()).toHaveLength(1));
        expect(answers()[0]).toMatchObject({id: 'r1', error: expect.stringContaining('refused')});
        expect(location.pathname).toBe('/');
    });

    it('opens requests one after the other', async () => {
        show();
        await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
        mocks.pending = [request(), request({id: 'r2', connectionId: 'c2', query: 'SELECT 2'})];
        await act(async () => mocks.notify());
        expect(location.pathname).toBe('/connections/c1/editor');

        await consume();
        await waitFor(() => expect(location.pathname).toBe('/connections/c2/editor'));
        await consume();
        expect(answers()).toEqual([{id: 'r1'}, {id: 'r2'}]);
    });

    it('never opens a request that expired in the queue', async () => {
        mocks.open = ['c1'];
        mocks.pending = [request({remainingMs: 0}), request({id: 'r2', query: 'SELECT 2'})];
        show();
        await waitFor(() => expect(location.state).toMatchObject({requestId: 'r2'}));
        expect(answers()).toEqual([{id: 'r1', error: expect.any(String)}]);
        expect(editorRequestStep('r1', true)).toBe('drop');
        expect(editorRequestStep('r2', true)).toBe('open');
    });

    it('lets the editor drop a query that was sent but expired before it opened', async () => {
        vi.useFakeTimers();
        try {
            mocks.open = ['c1'];
            mocks.pending = [request()];
            show();
            await act(async () => vi.advanceTimersByTimeAsync(0));
            expect(location.state).toMatchObject({requestId: 'r1'});
            expect(editorRequestStep('r1', false)).toBe('wait');
            expect(editorRequestStep('r1', true)).toBe('open');

            // The deadline counts even if the timer is late, as after a sleep.
            vi.setSystemTime(Date.now() + 50_000);
            expect(editorRequestStep('r1', true)).toBe('drop');

            await act(async () => vi.advanceTimersByTimeAsync(50_000));
            expect(answers()).toEqual([{id: 'r1', error: expect.any(String)}]);
            expect(editorRequestStep('r1', true)).toBe('drop');
        } finally {
            vi.useRealTimers();
        }
    });

    it('waits for a connection that something else is opening', async () => {
        mocks.connecting = ['c1'];
        mocks.pending = [request()];
        show();
        await waitFor(() => expect(mocks.switchConnection).toHaveBeenCalledWith('c1'));
        expect(mocks.connect).not.toHaveBeenCalled();
        expect(location.state).toBeNull();

        await act(async () => {
            mocks.connecting = [];
            mocks.open = ['c1'];
            mocks.rerender();
        });
        expect(location.state).toMatchObject({requestId: 'r1'});
    });

    it('reports the failure of a connection that something else was opening', async () => {
        mocks.connecting = ['c1'];
        mocks.pending = [request()];
        show();
        await waitFor(() => expect(mocks.switchConnection).toHaveBeenCalled());
        expect(answers()).toEqual([]);

        await act(async () => {
            mocks.connecting = [];
            mocks.rerender();
        });
        expect(answers()).toEqual([{id: 'r1', error: expect.any(String)}]);
        expect(location.state).toBeNull();
    });

    it('is not disturbed by a connection that opens after its request expired', async () => {
        vi.useFakeTimers();
        try {
            let connected: () => void = () => undefined;
            mocks.connect.mockImplementation(
                () => new Promise<void>((resolve) => (connected = resolve)),
            );
            mocks.connecting = ['c2'];
            mocks.pending = [
                request({remainingMs: 1_000}),
                request({id: 'r2', connectionId: 'c2'}),
            ];
            show();
            await act(async () => vi.advanceTimersByTimeAsync(1_000));
            expect(answers()).toEqual([{id: 'r1', error: expect.any(String)}]);

            await act(async () => connected());
            await act(async () => {
                mocks.connecting = [];
                mocks.open = ['c2'];
                mocks.rerender();
            });
            expect(location.state).toMatchObject({requestId: 'r2'});
        } finally {
            vi.useRealTimers();
        }
    });

    it('collects a request that arrived before it was listening', async () => {
        mocks.subscribe.mockImplementation(async () => {
            mocks.pending = [request()];
            return () => undefined;
        });
        show();
        await waitFor(() => expect(location.state).toMatchObject({requestId: 'r1'}));
    });

    it('counts the deadline from before the claim was answered', async () => {
        vi.useFakeTimers();
        try {
            mocks.open = ['c1'];
            const claimed = [request({remainingMs: 1_000})];
            mocks.call.mockImplementation(async (name: string) => {
                if (name !== 'claim_editor_requests') return undefined;
                await new Promise((resolve) => setTimeout(resolve, 2_000));
                return claimed.splice(0);
            });
            show();
            await act(async () => vi.advanceTimersByTimeAsync(2_000));
            expect(answers()).toEqual([{id: 'r1', error: expect.any(String)}]);
            expect(location.state).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('waits for the run to start before it opens the next request', async () => {
        mocks.open = ['c1', 'c2'];
        mocks.pending = [request(), request({id: 'r2', connectionId: 'c2'})];
        show();
        await waitFor(() => expect(location.state).toMatchObject({requestId: 'r1'}));

        // The editor has opened the tab, and has not started the run yet.
        await act(async () => {
            takeEditorRequest('r1');
            await navigate(location.pathname, {replace: true, state: {}});
        });
        expect(location.state).toEqual({});
        expect(mocks.switchConnection).not.toHaveBeenCalledWith('c2');
        expect(answers()).toEqual([]);

        await act(async () => confirmEditorRequest('r1'));
        expect(answers()).toEqual([{id: 'r1'}]);
        await waitFor(() => expect(location.state).toMatchObject({requestId: 'r2'}));
    });

    it('stays idle in the browser', () => {
        mocks.environment = 'browser';
        show();
        expect(mocks.call).not.toHaveBeenCalled();
        expect(mocks.subscribe).not.toHaveBeenCalled();
    });
});
