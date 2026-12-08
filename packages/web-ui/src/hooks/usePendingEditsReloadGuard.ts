import {useCallback, useRef, useState} from 'react';
import {hasPendingTableEdits} from '@/utils/autoRefresh';
import type {Tab} from '@/types/editor';

type PendingEditsTab = Pick<Tab, 'pendingChanges' | 'pendingInsertions' | 'pendingDeletions'>;

/**
 * Guards the explicit reloads of a result grid: filter, sort, paging, page
 * size, Run and the refresh shortcut. A reload replaces the rows and drops the
 * pending grid edits, so when the tab from `getTab` has pending edits, the
 * reload waits until the user confirms. A cancelled reload does not run.
 *
 * `cancelRevision` changes on each cancel. Put it in the `key` of a control
 * that keeps draft input (a typed filter or page number), so that the control
 * shows the loaded state again.
 */
export function usePendingEditsReloadGuard(getTab: () => PendingEditsTab | undefined) {
    const pendingReloadRef = useRef<(() => void) | null>(null);
    const [isConfirmOpen, setIsConfirmOpen] = useState(false);
    const [cancelRevision, setCancelRevision] = useState(0);

    const requestReload = useCallback(
        (reload: () => void) => {
            const tab = getTab();
            if (!tab || !hasPendingTableEdits(tab)) {
                reload();
                return;
            }
            pendingReloadRef.current = reload;
            setIsConfirmOpen(true);
        },
        [getTab],
    );

    const confirmReload = useCallback(() => {
        const reload = pendingReloadRef.current;
        pendingReloadRef.current = null;
        setIsConfirmOpen(false);
        reload?.();
    }, []);

    const cancelReload = useCallback(() => {
        pendingReloadRef.current = null;
        setIsConfirmOpen(false);
        setCancelRevision((revision) => revision + 1);
    }, []);

    return {requestReload, isConfirmOpen, confirmReload, cancelReload, cancelRevision};
}
