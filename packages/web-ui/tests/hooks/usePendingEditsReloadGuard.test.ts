import {act, renderHook} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {usePendingEditsReloadGuard} from '@/hooks/usePendingEditsReloadGuard';
import type {Tab} from '@/types/editor';

type PendingTab = Pick<Tab, 'pendingChanges' | 'pendingInsertions' | 'pendingDeletions'>;

const clean: PendingTab = {};
const withChanges: PendingTab = {
    pendingChanges: {'1': {pkOriginalValue: 1, changes: {name: 'x'}}},
};

function setup(tab: PendingTab | undefined) {
    const getTab = () => tab;
    return renderHook(() => usePendingEditsReloadGuard(getTab));
}

describe('usePendingEditsReloadGuard', () => {
    it('runs the reload at once when the tab has no pending edits', () => {
        const {result} = setup(clean);
        const reload = vi.fn();
        act(() => result.current.requestReload(reload));
        expect(reload).toHaveBeenCalledTimes(1);
        expect(result.current.isConfirmOpen).toBe(false);
    });

    it('runs the reload at once when there is no tab', () => {
        const {result} = setup(undefined);
        const reload = vi.fn();
        act(() => result.current.requestReload(reload));
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it('ignores empty pending maps', () => {
        const {result} = setup({pendingChanges: {}, pendingDeletions: {}, pendingInsertions: {}});
        const reload = vi.fn();
        act(() => result.current.requestReload(reload));
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it.each<[string, PendingTab]>([
        ['changed cells', withChanges],
        ['deleted rows', {pendingDeletions: {'1': 1}}],
        [
            'inserted rows',
            {pendingInsertions: {tmp: {} as NonNullable<Tab['pendingInsertions']>[string]}},
        ],
    ])('asks first when the tab has %s', (_name, tab) => {
        const {result} = setup(tab);
        const reload = vi.fn();
        act(() => result.current.requestReload(reload));
        expect(reload).not.toHaveBeenCalled();
        expect(result.current.isConfirmOpen).toBe(true);
    });

    it('runs the waiting reload once on confirm', () => {
        const {result} = setup(withChanges);
        const reload = vi.fn();
        act(() => result.current.requestReload(reload));
        act(() => result.current.confirmReload());
        expect(reload).toHaveBeenCalledTimes(1);
        expect(result.current.isConfirmOpen).toBe(false);
        expect(result.current.cancelRevision).toBe(0);

        act(() => result.current.confirmReload());
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it('drops the waiting reload on cancel and changes the cancel revision', () => {
        const {result} = setup(withChanges);
        const reload = vi.fn();
        act(() => result.current.requestReload(reload));
        act(() => result.current.cancelReload());
        expect(result.current.isConfirmOpen).toBe(false);
        expect(result.current.cancelRevision).toBe(1);

        act(() => result.current.confirmReload());
        expect(reload).not.toHaveBeenCalled();
    });

    it('keeps only the latest reload while the prompt is open', () => {
        const {result} = setup(withChanges);
        const first = vi.fn();
        const second = vi.fn();
        act(() => result.current.requestReload(first));
        act(() => result.current.requestReload(second));
        act(() => result.current.confirmReload());
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledTimes(1);
    });
});
