import {useCallback} from 'react';
import {useNavigate} from 'react-router-dom';
import {buildEditorRoute} from '@/routing';
import type {Tab} from '@/types/editor';
import {requestTab} from '@/utils/tabRequests';
import {useConnectionLayoutContext} from './useConnectionLayoutContext';
import {useDatabase} from './useDatabase';

export interface ConsoleRequest {
    readonly connectionId: string;
    readonly tab: Pick<Tab, 'title' | 'query'> &
        Pick<Partial<Tab>, 'schema' | 'database' | 'transactionMode'>;
}

/**
 * Opens a SQL console on any saved connection, connecting it first when
 * needed. Rejects when that fails. The query is never run.
 */
export function useOpenConsole(): (console: ConsoleRequest) => Promise<void> {
    const navigate = useNavigate();
    const {activeConnectionId, connect, getConnectionData} = useDatabase();
    const {hideSplitView, isSplitVisible, setExplorerConnectionId, splitView} =
        useConnectionLayoutContext();

    return useCallback(
        async ({connectionId, tab}) => {
            const request = {connectionId, tab: {...tab, type: 'console' as const}};
            if (connectionId !== activeConnectionId) {
                if (!getConnectionData(connectionId)?.isConnected) {
                    await connect(connectionId, {activate: false});
                }
                if (splitView && isSplitVisible) {
                    // Another pane may show that connection already.
                    if (splitView.connectionIds.includes(connectionId)) {
                        setExplorerConnectionId(connectionId);
                        requestTab(request);
                        return;
                    }
                    hideSplitView();
                }
            }
            requestTab(request);
            // The route makes the connection active; its editor takes the request.
            if (connectionId !== activeConnectionId) navigate(buildEditorRoute(connectionId));
        },
        [
            activeConnectionId,
            connect,
            getConnectionData,
            hideSplitView,
            isSplitVisible,
            navigate,
            setExplorerConnectionId,
            splitView,
        ],
    );
}
