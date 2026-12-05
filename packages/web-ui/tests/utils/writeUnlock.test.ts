import {afterEach, describe, expect, it} from 'vitest';
import {
    applyWriteUnlockStatus,
    clearWriteUnlockForTest,
    formatUnlockRemaining,
    isTemporaryWriteUnlocked,
    tabularisWindowId,
    writeUnlockSnapshot,
    writeUnlockStatus,
} from '@/utils/writeUnlock';

const active = {
    active: true,
    held_for_transaction: false,
    remaining_seconds: 125,
};

describe('temporary write unlock state', () => {
    afterEach(() => {
        clearWriteUnlockForTest();
    });

    it('keeps one window id and a stable snapshot', () => {
        expect(tabularisWindowId).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
        const first = writeUnlockSnapshot();
        expect(writeUnlockSnapshot()).toBe(first);
        applyWriteUnlockStatus('connection', active);
        expect(writeUnlockSnapshot()).not.toBe(first);
        expect(writeUnlockSnapshot()).toBe(writeUnlockSnapshot());
    });

    it('tracks the server grant and formats the countdown', () => {
        expect(isTemporaryWriteUnlocked('connection')).toBe(false);
        expect(writeUnlockStatus('connection').active).toBe(false);
        applyWriteUnlockStatus('connection', active);
        expect(isTemporaryWriteUnlocked('connection')).toBe(true);
        expect(formatUnlockRemaining(125)).toBe('2:05');
        expect(formatUnlockRemaining(0)).toBe('0:00');
        applyWriteUnlockStatus('connection', {
            active: false,
            held_for_transaction: false,
            remaining_seconds: 0,
        });
        expect(isTemporaryWriteUnlocked('connection')).toBe(false);
    });
});
