/**
 * A tab to open in the editor that shows a connection, which the caller may
 * not reach: it can belong to another connection, or to a pane of the split
 * view, which has its own tabs. That editor takes the request once its saved
 * tabs are in: loading them replaces its tabs.
 */
import type {Tab} from '@/types/editor';

export interface TabRequest {
    readonly connectionId: string;
    readonly tab: Partial<Omit<Tab, 'connectionId'>> & Pick<Tab, 'type' | 'title'>;
}

let pending: TabRequest | null = null;
const listeners = new Set<() => void>();

export function getTabRequest(): TabRequest | null {
    return pending;
}

export function subscribeTabRequests(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function requestTab(request: TabRequest | null): void {
    pending = request;
    listeners.forEach((listener) => listener());
}

/**
 * Several editors can be mounted. Only the first one gets it: in the split view
 * that is the pane, whose effects run before those of the editor around it.
 */
export function takeTabRequest(request: TabRequest): boolean {
    if (pending !== request) return false;
    pending = null;
    return true;
}
