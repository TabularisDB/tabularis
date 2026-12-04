import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {act, renderHook} from '@testing-library/react';
import type {TabularisClient} from '@/api/client';
import type {DeleteImpact} from '@/api/contract';
import type {DriverCapabilities} from '@/types/plugins';
import {useDeleteImpactConfirmation} from '@/hooks/useDeleteImpactConfirmation';
import {DELETE_IMPACT_LOADING_DELAY_MS} from '@/utils/deleteImpact';

const SQL = {sql_dialect: 'postgres'} as DriverCapabilities;

function impact(overrides: Partial<DeleteImpact> = {}): DeleteImpact {
    return {
        status: 'checked',
        entries: [],
        blocked: false,
        limitReached: false,
        incomplete: false,
        maxDepth: 3,
        rowCap: 1000,
        timeoutSecs: 15,
        ...overrides,
    };
}

const referenced = impact({
    entries: [
        {
            table: 'books',
            schema: 'public',
            constraint: 'books_author_id_fkey',
            columns: ['author_id'],
            via: 'authors',
            depth: 1,
            action: 'cascade',
            rows: 2,
            cycle: false,
        },
    ],
});

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return {promise, resolve, reject};
}

function setup(call: ReturnType<typeof vi.fn>, capabilities: DriverCapabilities | null = SQL) {
    const client = {call} as unknown as TabularisClient;
    return renderHook(() => useDeleteImpactConfirmation(client, 'conn-1', capabilities));
}

describe('useDeleteImpactConfirmation', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('sends the rows and scope and goes on silently when nothing references them', async () => {
        const call = vi.fn().mockResolvedValue(impact());
        const {result} = setup(call);
        let proceed: boolean | undefined;
        await act(async () => {
            proceed = await result.current.confirmDeleteImpact('authors', [{id: 1}], {
                schema: 'public',
            });
        });
        expect(call).toHaveBeenCalledWith('preview_delete_impact', {
            connectionId: 'conn-1',
            table: 'authors',
            rows: [{id: 1}],
            schema: 'public',
        });
        expect(proceed).toBe(true);
        expect(result.current.modalProps.isOpen).toBe(false);
    });

    it('skips the check for drivers without a SQL dialect or read-only ones', async () => {
        const call = vi.fn();
        for (const caps of [null, {} as DriverCapabilities, {...SQL, readonly: true}]) {
            const {result} = setup(call, caps);
            await expect(result.current.confirmDeleteImpact('t', [{id: 1}], {})).resolves.toBe(
                true,
            );
        }
        expect(call).not.toHaveBeenCalled();
    });

    it('goes on when the driver cannot tell', async () => {
        const call = vi.fn().mockResolvedValue(impact({status: 'unsupported'}));
        const {result} = setup(call);
        await act(async () => {
            await expect(result.current.confirmDeleteImpact('t', [{id: 1}], {})).resolves.toBe(
                true,
            );
        });
        expect(result.current.modalProps.isOpen).toBe(false);
    });

    it('waits for the user when rows are referenced', async () => {
        const call = vi.fn().mockResolvedValue(referenced);
        const {result} = setup(call);
        let pending!: Promise<boolean>;
        await act(async () => {
            pending = result.current.confirmDeleteImpact('authors', [{id: 1}], {});
        });
        expect(result.current.modalProps).toMatchObject({
            isOpen: true,
            phase: 'result',
            table: 'authors',
            rowCount: 1,
            impact: referenced,
        });
        act(() => result.current.modalProps.onClose());
        await expect(pending).resolves.toBe(false);
        expect(result.current.modalProps.isOpen).toBe(false);

        await act(async () => {
            pending = result.current.confirmDeleteImpact('authors', [{id: 1}], {});
        });
        act(() => result.current.modalProps.onConfirm());
        await expect(pending).resolves.toBe(true);
    });

    it('shows progress only for a slow check, which the user can skip', async () => {
        const slow = deferred<DeleteImpact>();
        const call = vi.fn().mockReturnValue(slow.promise);
        const {result} = setup(call);
        let pending!: Promise<boolean>;
        act(() => {
            pending = result.current.confirmDeleteImpact('authors', [{id: 1}], {});
        });
        act(() => vi.advanceTimersByTime(DELETE_IMPACT_LOADING_DELAY_MS - 1));
        expect(result.current.modalProps.isOpen).toBe(false);
        act(() => vi.advanceTimersByTime(1));
        expect(result.current.modalProps).toMatchObject({isOpen: true, phase: 'loading'});

        act(() => result.current.modalProps.onSkip());
        await expect(pending).resolves.toBe(true);
        // The late answer no longer opens the dialog.
        await act(async () => slow.resolve(referenced));
        expect(result.current.modalProps.isOpen).toBe(false);
    });

    it('checks a selection over the row cap only when asked', async () => {
        const call = vi
            .fn()
            .mockResolvedValueOnce(impact({status: 'tooManyRows'}))
            .mockResolvedValueOnce(referenced);
        const {result} = setup(call);
        let pending!: Promise<boolean>;
        await act(async () => {
            pending = result.current.confirmDeleteImpact('authors', [{id: 1}], {});
        });
        expect(result.current.modalProps.impact?.status).toBe('tooManyRows');
        await act(async () => result.current.modalProps.onCheckAnyway());
        expect(call).toHaveBeenLastCalledWith(
            'preview_delete_impact',
            expect.objectContaining({force: true}),
        );
        expect(result.current.modalProps.impact).toBe(referenced);
        act(() => result.current.modalProps.onClose());
        await expect(pending).resolves.toBe(false);
    });

    it('shows a failed check and lets the user decide', async () => {
        const call = vi.fn().mockRejectedValue(new Error('connection lost'));
        const {result} = setup(call);
        let pending!: Promise<boolean>;
        await act(async () => {
            pending = result.current.confirmDeleteImpact('authors', [{id: 1}], {});
        });
        expect(result.current.modalProps).toMatchObject({phase: 'error'});
        expect(result.current.modalProps.error).toMatch(/connection lost/);
        act(() => result.current.modalProps.onConfirm());
        await expect(pending).resolves.toBe(true);
    });

    it('cancels a pending delete when a new one starts or the editor unmounts', async () => {
        const call = vi.fn().mockResolvedValue(referenced);
        const {result, unmount} = setup(call);
        let first!: Promise<boolean>;
        let second!: Promise<boolean>;
        await act(async () => {
            first = result.current.confirmDeleteImpact('authors', [{id: 1}], {});
        });
        await act(async () => {
            second = result.current.confirmDeleteImpact('authors', [{id: 2}], {});
        });
        await expect(first).resolves.toBe(false);
        expect(result.current.modalProps.isOpen).toBe(true);
        unmount();
        await expect(second).resolves.toBe(false);
    });
});
