import {act, renderHook, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {usePluginDecorations, type UsePluginDecorationsParams} from '@/hooks/usePluginDecorations';
import type {DecorationResult} from '@/types/pluginDecorations';
import {EMPTY_DECORATIONS} from '@/utils/pluginDecorationLoader';

const loaderMocks = vi.hoisted(() => {
    let revision = 0;
    const listeners = new Set<() => void>();
    return {
        getRevision: vi.fn(() => revision),
        bumpRevision: () => {
            revision += 1;
            for (const listener of listeners) listener();
        },
        resetRevision: () => {
            revision = 0;
            listeners.clear();
        },
        subscribe: vi.fn((listener: () => void) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        }),
        hasTableProviders: vi.fn<(driver: string) => boolean>(() => true),
        hasColumnProviders: vi.fn<(slot: string, driver: string) => boolean>(() => true),
        resolveTable: vi.fn(),
        resolveColumn: vi.fn(),
    };
});

vi.mock('@/utils/pluginDecorationLoader', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/pluginDecorationLoader')>();
    return {
        ...actual,
        getDecorationRegistryRevision: loaderMocks.getRevision,
        subscribeDecorationRegistry: loaderMocks.subscribe,
        hasTableDecorationProviders: loaderMocks.hasTableProviders,
        hasColumnDecorationProviders: loaderMocks.hasColumnProviders,
        resolveTableDecorations: loaderMocks.resolveTable,
        resolveColumnDecorations: loaderMocks.resolveColumn,
    };
});

const sampleTables = [{name: 'orders', comment: 'Customer orders'}];
const sampleColumns = [
    {
        name: 'amount',
        data_type: 'decimal',
        is_pk: false,
        is_nullable: false,
        comment: 'Net amount',
    },
];

describe('usePluginDecorations', () => {
    beforeEach(() => {
        loaderMocks.resetRevision();
        loaderMocks.getRevision.mockClear();
        loaderMocks.subscribe.mockClear();
        loaderMocks.hasTableProviders.mockReset().mockReturnValue(true);
        loaderMocks.hasColumnProviders.mockReset().mockReturnValue(true);
        loaderMocks.resolveTable.mockReset();
        loaderMocks.resolveColumn.mockReset();
    });

    it('returns EMPTY_DECORATIONS without async work when no providers exist', () => {
        loaderMocks.hasTableProviders.mockReturnValue(false);
        loaderMocks.hasColumnProviders.mockReturnValue(false);

        const {result: tableResult} = renderHook(() =>
            usePluginDecorations({
                slot: 'explorer.table.decoration',
                connectionId: 'conn-1',
                driver: 'mysql',
                tables: sampleTables,
            }),
        );
        const {result: columnResult} = renderHook(() =>
            usePluginDecorations({
                slot: 'data-grid.column-header.decoration',
                connectionId: 'conn-1',
                driver: 'mysql',
                tableName: 'orders',
                columns: sampleColumns,
            }),
        );

        expect(tableResult.current).toBe(EMPTY_DECORATIONS);
        expect(columnResult.current).toBe(EMPTY_DECORATIONS);
        expect(loaderMocks.resolveTable).not.toHaveBeenCalled();
        expect(loaderMocks.resolveColumn).not.toHaveBeenCalled();
    });

    it('resolves table decorations for explorer.table.decoration', async () => {
        const expected = new Map<string, DecorationResult>([
            ['orders', {secondaryText: 'Customer orders', badge: 'CORE'}],
        ]);
        loaderMocks.resolveTable.mockResolvedValue(expected);

        const {result} = renderHook(() =>
            usePluginDecorations({
                slot: 'explorer.table.decoration',
                connectionId: 'conn-1',
                driver: 'mysql',
                database: 'shop',
                schema: 'public',
                tables: sampleTables,
            }),
        );

        await waitFor(() => {
            expect(result.current).toBe(expected);
        });
        expect(loaderMocks.resolveTable).toHaveBeenCalledWith(
            {
                connectionId: 'conn-1',
                driver: 'mysql',
                database: 'shop',
                schema: 'public',
            },
            sampleTables,
            expect.objectContaining({signal: expect.any(AbortSignal)}),
        );
    });

    it('resolves column decorations for column slots', async () => {
        const expected = new Map<string, DecorationResult>([
            ['amount', {secondaryText: 'Total USD', badge: 'MONEY'}],
        ]);
        loaderMocks.resolveColumn.mockResolvedValue(expected);

        const {result} = renderHook(() =>
            usePluginDecorations({
                slot: 'data-grid.column-header.decoration',
                connectionId: 'conn-1',
                driver: 'postgres',
                database: 'shop',
                schema: 'public',
                tableName: 'orders',
                columns: sampleColumns,
            }),
        );

        await waitFor(() => {
            expect(result.current).toBe(expected);
        });
        expect(loaderMocks.resolveColumn).toHaveBeenCalledWith(
            'data-grid.column-header.decoration',
            {
                connectionId: 'conn-1',
                driver: 'postgres',
                database: 'shop',
                schema: 'public',
                tableName: 'orders',
            },
            sampleColumns,
            expect.objectContaining({signal: expect.any(AbortSignal)}),
        );
    });

    it('aborts in-flight requests and ignores late resolutions when inputs change', async () => {
        let resolveFirst!: (value: ReadonlyMap<string, DecorationResult>) => void;
        let firstSignal: AbortSignal | undefined;
        const firstMap = new Map<string, DecorationResult>([['orders', {badge: 'STALE'}]]);
        const secondMap = new Map<string, DecorationResult>([['invoices', {badge: 'FRESH'}]]);

        loaderMocks.resolveTable
            .mockImplementationOnce((_scope, _tables, options) => {
                firstSignal = options?.signal;
                return new Promise<ReadonlyMap<string, DecorationResult>>((resolve) => {
                    resolveFirst = resolve;
                });
            })
            .mockResolvedValueOnce(secondMap);

        const {result, rerender} = renderHook(
            (props: UsePluginDecorationsParams) => usePluginDecorations(props),
            {
                initialProps: {
                    slot: 'explorer.table.decoration',
                    connectionId: 'conn-1',
                    driver: 'mysql',
                    tables: sampleTables,
                } as UsePluginDecorationsParams,
            },
        );

        rerender({
            slot: 'explorer.table.decoration',
            connectionId: 'conn-1',
            driver: 'mysql',
            tables: [{name: 'invoices', comment: null}],
        });

        expect(firstSignal?.aborted).toBe(true);
        await waitFor(() => {
            expect(result.current).toBe(secondMap);
        });

        await act(async () => {
            resolveFirst(firstMap);
        });
        expect(result.current).toBe(secondMap);
    });

    it('re-resolves when the decoration registry revision changes', async () => {
        const firstMap = new Map<string, DecorationResult>([['orders', {badge: 'V1'}]]);
        const secondMap = new Map<string, DecorationResult>([['orders', {badge: 'V2'}]]);
        loaderMocks.resolveTable.mockResolvedValueOnce(firstMap).mockResolvedValueOnce(secondMap);

        const {result} = renderHook(() =>
            usePluginDecorations({
                slot: 'explorer.table.decoration',
                connectionId: 'conn-1',
                driver: 'mysql',
                tables: sampleTables,
            }),
        );

        await waitFor(() => {
            expect(result.current).toBe(firstMap);
        });

        act(() => {
            loaderMocks.bumpRevision();
        });

        await waitFor(() => {
            expect(result.current).toBe(secondMap);
        });
        expect(loaderMocks.resolveTable).toHaveBeenCalledTimes(2);
    });
});
