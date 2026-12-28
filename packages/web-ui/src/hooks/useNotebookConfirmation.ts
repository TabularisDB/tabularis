import {
    useContext,
    useEffectEvent,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
    type RefObject,
} from 'react';
import {ProductionGuardContext, type GuardRequest} from './useProductionGuard';

// Split panes have independent editor providers, but share a document and Tab trap.
let owner: symbol | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

function setOwner(next: symbol | null) {
    owner = next;
    listeners.forEach((notify) => notify());
}

export function hasNotebookConfirmation() {
    return owner !== null;
}

function claim(token: symbol) {
    if (hasNotebookConfirmation()) return;
    setOwner(token);
    return () => setOwner(null);
}

/** Claim before mounting a portal, even when two requests commit in the same render. */
export function useNotebookConfirmation(pending: boolean, onConflict: () => void) {
    const [token] = useState(() => Symbol());
    const ownsConfirmation = useSyncExternalStore(subscribe, () => owner === token);
    const reject = useEffectEvent(onConflict);
    useLayoutEffect(() => {
        if (!pending) return;
        const release = claim(token);
        if (!release) reject();
        return release;
    }, [pending, token]);
    return pending && ownsConfirmation;
}

// Production prompts are rendered outside the notebook. Intercept only actual
// requests, after the shared guard has applied read-only and snooze policy.
export function useNotebookProductionRequest(
    isActive: boolean,
    run: RefObject<{controller: AbortController} | null>,
) {
    const request = useContext(ProductionGuardContext);
    const active = useRef(isActive);
    const pending = useRef<AbortController | null>(null);
    useLayoutEffect(() => {
        active.current = isActive;
        return () => {
            active.current = false;
            pending.current?.abort();
        };
    }, [isActive]);

    return useMemo<GuardRequest | null>(() => {
        if (!request) return null;
        return async (id, name, sql, signal, options) => {
            const controller = run.current?.controller;
            // Only the running plan's own request participates in this scope.
            if (!controller || controller.signal !== signal)
                return request(id, name, sql, signal, options);
            const release = active.current && claim(Symbol());
            if (!release) {
                controller.abort();
                return false;
            }
            pending.current = controller;
            try {
                return await request(id, name, sql, signal, options);
            } finally {
                pending.current = null;
                release();
            }
        };
    }, [request, run]);
}
