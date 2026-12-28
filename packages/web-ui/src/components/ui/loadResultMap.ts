let request: Promise<typeof import('./ResultMap')> | undefined;

/**
 * Loads the result map, and the bundled world outline with it, in its own
 * chunk, so grid and chart panels never fetch it (#1863). Later calls share
 * the request; a failed one can be retried.
 */
export function loadResultMap(): Promise<typeof import('./ResultMap')> {
    request ??= import('./ResultMap').catch((error: unknown) => {
        request = undefined;
        throw error;
    });
    return request;
}

/** Starts loading the map ahead of a likely switch to Map view. */
export function preloadResultMap(): void {
    // A failed preload is retried when the map is actually shown.
    loadResultMap().catch(() => {});
}
