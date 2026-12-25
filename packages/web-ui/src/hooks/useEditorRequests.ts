import {useCallback, useEffect, useRef, useState} from 'react';
import {useLocation, useNavigate} from 'react-router-dom';
import {buildEditorRoute} from '@/routing';
import type {ConsoleEditorNavigationRequest} from '@/types/editor';
import type {EditorRequest} from '@/types/editorRequests';
import {
    EDITOR_REQUEST_OPENED_EVENT,
    isEditorRequestTaken,
    markEditorRequestReceived,
    setCurrentEditorRequest,
} from '@/utils/editorRequests';
import {toErrorMessage} from '@/utils/errors';
import {useConnectionLayoutContext} from './useConnectionLayoutContext';
import {useDatabase} from './useDatabase';
import {usePlatformCapabilities} from './usePlatformCapabilities';
import {useTabularisClient} from './useTabularisClient';

const TOO_LATE = 'The connection took too long to open';

interface QueuedRequest {
    readonly request: EditorRequest;
    /** A query must not open, or run, after its client was told that it did not. */
    readonly deadline: number;
}

/**
 * Opens the queries sent by the `open_in_editor` MCP tool, one at a time, and
 * tells the waiting client how it went. The editor confirms each one.
 */
export function useEditorRequests(): void {
    const client = useTabularisClient();
    const platform = usePlatformCapabilities();
    const isDesktop = platform.negotiation.environment === 'tauri';
    const navigate = useNavigate();
    const location = useLocation();
    const {activeConnectionId, connect, getConnectionData, loadConnections, switchConnection} =
        useDatabase();
    const {hideSplitView, isSplitVisible, setExplorerConnectionId, splitView} =
        useConnectionLayoutContext();
    const waiting = useRef<QueuedRequest[]>([]);
    /** Its connection is open or opening, and is becoming the active one. */
    const [ready, setReady] = useState<EditorRequest | null>(null);
    const current = useRef<EditorRequest | null>(null);
    const expiry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const openNextRef = useRef<() => void>(() => {});

    const finish = useCallback(
        (request: EditorRequest, error?: string) => {
            if (current.current !== request) return;
            clearTimeout(expiry.current);
            current.current = null;
            setCurrentEditorRequest(null);
            client
                .call('complete_editor_request', {id: request.id, ...(error ? {error} : {})})
                .catch((failure: unknown) => {
                    console.warn('Failed to answer an editor request:', failure);
                });
            openNextRef.current();
        },
        [client],
    );

    const openNext = useCallback(async () => {
        if (current.current) return;
        const next = waiting.current.shift();
        if (!next) return;
        const {request, deadline} = next;
        current.current = request;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            finish(request, TOO_LATE);
            return;
        }
        setCurrentEditorRequest({id: request.id, deadline});
        expiry.current = setTimeout(() => finish(request, TOO_LATE), remaining);
        try {
            const connection = getConnectionData(request.connectionId);
            if (connection?.isConnected || connection?.isConnecting) {
                switchConnection(request.connectionId);
            } else {
                await loadConnections();
                await connect(request.connectionId);
            }
            // It can have expired meanwhile, and another one be open now.
            if (current.current === request) setReady(request);
        } catch (error) {
            finish(request, toErrorMessage(error));
        }
    }, [connect, finish, getConnectionData, loadConnections, switchConnection]);

    useEffect(() => {
        openNextRef.current = () => void openNext();
    }, [openNext]);

    // Runs after the effects of the editor route below this hook, which
    // redirects to a newly active connection and would drop the route state.
    // Another navigation, such as restoring the last session on startup, can
    // still get in between. Until the editor confirms, which it does as it opens
    // the tab, the request has not been opened and is safe to send again.
    useEffect(() => {
        if (!ready || ready !== current.current || isEditorRequestTaken(ready.id)) return;
        // The user, or the session restore, may have started this connection.
        const connection = getConnectionData(ready.connectionId);
        if (!connection?.isConnected) {
            if (!connection?.isConnecting) {
                finish(ready, connection?.error ?? 'The connection could not be opened');
            }
            return;
        }
        if (ready.connectionId !== activeConnectionId) {
            switchConnection(ready.connectionId);
            return;
        }
        const sent = location.state as Partial<ConsoleEditorNavigationRequest> | null;
        if (sent?.requestId === ready.id) return;
        const state: ConsoleEditorNavigationRequest = {
            kind: 'console',
            requestId: ready.id,
            initialQuery: ready.query,
            targetConnectionId: ready.connectionId,
            ...(ready.title ? {queryName: ready.title} : {}),
            ...(ready.database ? {database: ready.database} : {}),
            ...(ready.run ? {} : {preventAutoRun: true}),
            ...(ready.readOnly ? {readOnlyRun: true} : {}),
        };
        // A split view replaces the routed editor, so the query can only show in
        // one of its panes.
        if (splitView && isSplitVisible) {
            if (splitView.connectionIds.includes(ready.connectionId)) {
                setExplorerConnectionId(ready.connectionId);
            } else {
                hideSplitView();
            }
        }
        // The connection's own route: `/editor` redirects there and remounts
        // the editor, which drops a query already running.
        navigate(buildEditorRoute(ready.connectionId), {state});
    }, [
        activeConnectionId,
        finish,
        getConnectionData,
        hideSplitView,
        isSplitVisible,
        location,
        navigate,
        ready,
        setExplorerConnectionId,
        splitView,
        switchConnection,
    ]);

    useEffect(() => {
        const onOpened = (event: Event) => {
            const request = current.current;
            if (request?.id === (event as CustomEvent<string>).detail) finish(request);
        };
        window.addEventListener(EDITOR_REQUEST_OPENED_EVENT, onOpened);
        return () => window.removeEventListener(EDITOR_REQUEST_OPENED_EVENT, onOpened);
    }, [finish]);

    useEffect(() => {
        if (!isDesktop) return;
        let disposed = false;
        let unlisten: (() => void) | undefined;
        const collect = () => {
            // `remainingMs` counts from the claim, which a slow answer must not extend.
            const asked = Date.now();
            client
                .call('claim_editor_requests', undefined)
                .then((requests) => {
                    if (requests.length > 0) markEditorRequestReceived();
                    waiting.current.push(
                        ...requests.map((request) => ({
                            request,
                            deadline: asked + request.remainingMs,
                        })),
                    );
                    openNextRef.current();
                })
                .catch((error: unknown) => {
                    console.warn('Failed to collect editor requests:', error);
                });
        };
        client
            .subscribe('tabularis://editor-requests', collect)
            .then((cleanup) => {
                if (disposed) {
                    cleanup();
                    return;
                }
                unlisten = cleanup;
                // One may have arrived after the first look and before this.
                collect();
            })
            .catch((error: unknown) => {
                console.warn('Failed to listen for editor requests:', error);
            });
        // Requests may have arrived before this mounted.
        collect();
        return () => {
            disposed = true;
            unlisten?.();
        };
    }, [client, isDesktop]);
}
