let request: Promise<typeof import('@/components/vbi/ResultPivot')> | undefined;

/**
 * Loads the Headless VBI Pivot & Visual Explorer (along with VBI, VQuery, VSeed,
 * VChart, and VTable) in its own lazy chunk so grid-only panels never fetch it.
 * Later calls share the request; a failed one can be retried.
 */
export function loadResultPivot(): Promise<typeof import('@/components/vbi/ResultPivot')> {
    request ??= import('@/components/vbi/ResultPivot').catch((error: unknown) => {
        request = undefined;
        throw error;
    });
    return request;
}

/** Starts loading the Pivot & Visual Explorer chunk ahead of a switch to Pivot view. */
export function preloadResultPivot(): void {
    loadResultPivot().catch(() => {});
}
