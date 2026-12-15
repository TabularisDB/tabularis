/**
 * Runs `refresh` for a key, never twice at once.
 *
 * A request that arrives while one is running does not start a second pass in
 * parallel: parallel passes read the catalogue at different moments and can
 * land out of order, leaving the older snapshot on screen. Requests that pile
 * up behind a running pass collapse into a single follow-up that starts when
 * it ends, so it reads the catalogue after the last request.
 */
export function createCoalescedRefresh(
    refresh: (key: string) => Promise<unknown>,
    onError: (error: unknown) => void,
) {
    const running = new Set<string>();
    const again = new Set<string>();
    let disposed = false;

    const trigger = (key: string): void => {
        if (disposed) return;
        if (running.has(key)) {
            again.add(key);
            return;
        }
        running.add(key);
        refresh(key)
            .catch(onError)
            .finally(() => {
                running.delete(key);
                if (again.delete(key)) trigger(key);
            });
    };

    return {
        trigger,
        /** Drops queued follow-ups; a pass already running still finishes. */
        dispose: () => {
            disposed = true;
            again.clear();
        },
    };
}
