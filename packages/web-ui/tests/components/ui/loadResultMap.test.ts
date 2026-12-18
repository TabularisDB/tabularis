import {describe, it, expect, vi} from 'vitest';

/** A fresh loader whose map import runs `factory`; counts the imports. */
async function freshLoader(factory: () => {ResultMap: () => null}) {
    const imports = {count: 0};
    vi.resetModules();
    vi.doMock('@/components/ui/ResultMap', () => {
        imports.count++;
        return factory();
    });
    const loader = await import('@/components/ui/loadResultMap');
    return {...loader, imports};
}

const map = () => ({ResultMap: () => null});
const offline = (): never => {
    throw new Error('offline');
};

describe('loadResultMap', () => {
    it('shares one request between callers', async () => {
        const {loadResultMap, imports} = await freshLoader(map);
        const first = loadResultMap();
        expect(loadResultMap()).toBe(first);
        await expect(first).resolves.toHaveProperty('ResultMap');
        expect(imports.count).toBe(1);
    });

    it('retries after a failed load', async () => {
        let online = false;
        const {loadResultMap} = await freshLoader(() => (online ? map() : offline()));
        await expect(loadResultMap()).rejects.toThrow();

        online = true;
        await expect(loadResultMap()).resolves.toHaveProperty('ResultMap');
    });

    it('preloads without surfacing a failure', async () => {
        const {preloadResultMap, imports} = await freshLoader(offline);
        expect(() => preloadResultMap()).not.toThrow();
        // Let the rejected import settle; an unhandled rejection would fail the run.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(imports.count).toBe(1);
    });
});
