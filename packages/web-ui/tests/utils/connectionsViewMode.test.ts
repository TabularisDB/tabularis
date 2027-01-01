import {describe, expect, it} from 'vitest';
import {resolveConnectionsViewMode} from '@/utils/connectionsViewMode';

describe('connectionsViewMode', () => {
    it.each(['grid', 'list'] as const)('keeps the stored %s layout', (mode) => {
        expect(resolveConnectionsViewMode(mode)).toBe(mode);
    });

    it.each([undefined, null, '', 'table', 1, {}])('falls back to grid for %j', (stored) => {
        expect(resolveConnectionsViewMode(stored)).toBe('grid');
    });
});
