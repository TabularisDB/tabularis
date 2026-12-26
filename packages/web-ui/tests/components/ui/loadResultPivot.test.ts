import {describe, it, expect, vi} from 'vitest';

/** A fresh loader whose pivot import runs `factory`; counts the imports. */
async function freshLoader(factory: () => {ResultPivot: () => null}) {
    const imports = {count: 0};
    vi.resetModules();
    vi.doMock('@/components/vbi/ResultPivot', () => {
        imports.count++;
        return factory();
    });
    const loader = await import('@/components/ui/loadResultPivot');
    return {...loader, imports};
}

const pivot = () => ({ResultPivot: () => null});
const offline = (): never => {
    throw new Error('offline');
};

describe('loadResultPivot', () => {
    it('shares one request between callers', async () => {
        const {loadResultPivot, imports} = await freshLoader(pivot);
        const first = loadResultPivot();
        expect(loadResultPivot()).toBe(first);
        await expect(first).resolves.toHaveProperty('ResultPivot');
        expect(imports.count).toBe(1);
    });

    it('retries after a failed load', async () => {
        let online = false;
        const {loadResultPivot} = await freshLoader(() => (online ? pivot() : offline()));
        await expect(loadResultPivot()).rejects.toThrow();

        online = true;
        await expect(loadResultPivot()).resolves.toHaveProperty('ResultPivot');
    });

    it('preloads without surfacing a failure', async () => {
        const {preloadResultPivot, imports} = await freshLoader(offline);
        expect(() => preloadResultPivot()).not.toThrow();
        // Let the rejected import settle; an unhandled rejection would fail the run.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(imports.count).toBe(1);
    });
});
