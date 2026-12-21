import {useCallback, useEffect, useState} from 'react';
import type {TabularisClient} from '@/api/client';
import type {EventPayload} from '@/api/events';
import {useLocalAdminAccess} from '@/hooks/useLocalAdminAccess';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import type {TeamShareStatus} from '@/utils/teamShare';

type TeamShareEvent = 'team-share-synced' | 'team-share-locked' | 'team-share-status';

/**
 * Subscribe to a team share event and return the cleanup, for use as an effect
 * body. A failed subscription (a web session without local-admin access) only
 * means no live updates, so it is not an error.
 */
export function listenTeamShare<K extends TeamShareEvent>(
    client: TabularisClient,
    event: K,
    handler: (payload: EventPayload<K>) => void,
): () => void {
    let disposed = false;
    let stop: (() => void) | undefined;
    client
        .subscribe(event, handler)
        .then((cleanup) => {
            if (disposed) cleanup();
            else stop = cleanup;
        })
        .catch((e: unknown) => console.debug(`Not listening for ${event}:`, e));
    return () => {
        disposed = true;
        stop?.();
    };
}

/**
 * Team share status for screens that need to know whether a connection is
 * shared and whether the vault is open.
 *
 * Refreshes itself after every sync and every unlock, lock or leave, so the
 * connections screen and the settings panel stay in agreement. Stays `null`
 * for a web session without local-admin access, which cannot use the share.
 */
export function useTeamShare() {
    const client = useTabularisClient();
    const allowed = useLocalAdminAccess();
    const [status, setStatus] = useState<TeamShareStatus | null>(null);

    const refresh = useCallback(async () => {
        if (!allowed) return;
        try {
            setStatus(await client.call('get_team_share_status', undefined));
        } catch (e) {
            console.error('Failed to load the team share status:', e);
        }
    }, [client, allowed]);

    // The state is only ever set from a promise or event callback, never
    // synchronously while the effect body runs.
    useEffect(() => {
        if (!allowed) return;
        const load = () => {
            client
                .call('get_team_share_status', undefined)
                .then(setStatus)
                .catch((e: unknown) => console.error('Failed to load the team share status:', e));
        };
        load();
        const stopSynced = listenTeamShare(client, 'team-share-synced', load);
        const stopStatus = listenTeamShare(client, 'team-share-status', setStatus);
        return () => {
            stopSynced();
            stopStatus();
        };
    }, [client, allowed]);

    /**
     * Move connections in or out of the share. One call for the whole
     * selection, so a multi-select costs a single write to the shared folder.
     */
    const setConnectionsShared = useCallback(
        async (connectionIds: string[], shared: boolean) => {
            const next = await client.call('set_connections_shared', {connectionIds, shared});
            setStatus(next);
            return next;
        },
        [client],
    );

    return {status, setStatus, refresh, setConnectionsShared};
}
