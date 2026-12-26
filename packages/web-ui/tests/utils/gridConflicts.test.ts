import {describe, expect, it, vi} from 'vitest';
import type {TableColumn} from '@/types/editor';
import type {DriverCapabilities} from '@/types/plugins';
import {
    buildRowOriginalValues,
    buildSelectRowByPkSql,
    capturePendingOriginalValue,
    capturePendingOriginalValueCopies,
    captureStagedOriginalValue,
    isOptimisticComparableValue,
    keepPendingOriginalValues,
    mergeConflictOriginals,
    planOptimisticRowUpdates,
    releasePendingOriginalValue,
    releaseStagedOriginalValue,
    saveGridEditsWithConflictHandling,
    valuesEqualForConflictCheck,
} from '@/utils/gridConflicts';
import {USE_DEFAULT_SENTINEL} from '@/utils/dataGrid';

function col(name: string, dataType: string): TableColumn {
    return {
        name,
        data_type: dataType,
        is_nullable: true,
        is_primary_key: false,
        is_auto_increment: false,
    };
}

describe('gridConflicts', () => {
    describe('isOptimisticComparableValue', () => {
        it('allows comparable scalar values and SQL NULL', () => {
            expect(isOptimisticComparableValue('Alice', col('name', 'varchar'))).toBe(true);
            expect(isOptimisticComparableValue(42, col('age', 'integer'))).toBe(true);
            expect(isOptimisticComparableValue(true, col('active', 'boolean'))).toBe(true);
            expect(isOptimisticComparableValue(null, col('note', 'text'))).toBe(true);
        });

        it('skips non-comparable column types and wire values as a safe fallback', () => {
            expect(isOptimisticComparableValue('{"a":1}', col('meta', 'jsonb'))).toBe(false);
            expect(isOptimisticComparableValue('{"a":1}', col('meta', 'json'))).toBe(false);
            expect(isOptimisticComparableValue(1.25, col('price', 'float8'))).toBe(false);
            expect(isOptimisticComparableValue('0x01', col('payload', 'bytea'))).toBe(false);
            expect(isOptimisticComparableValue('POINT(1 2)', col('loc', 'geometry'))).toBe(false);
            expect(isOptimisticComparableValue({a: 1}, col('raw', 'text'))).toBe(false);
            expect(
                isOptimisticComparableValue(
                    'BLOB:4:application/octet-stream:AAECAw==',
                    col('raw', 'text'),
                ),
            ).toBe(false);
            expect(isOptimisticComparableValue(undefined, col('name', 'text'))).toBe(false);
        });
    });

    describe('planOptimisticRowUpdates', () => {
        const columnsMeta = [
            col('id', 'integer'),
            col('name', 'text'),
            col('email', 'text'),
            col('meta', 'jsonb'),
        ];

        it('threads updated comparable values across multi-column edits and omits non-comparable columns', () => {
            const pkVal = {id: 1};
            const originals = {name: 'Alice', email: 'a@example.com', meta: '{"v":1}'};
            const changes = {name: 'Alicia', email: 'alicia@example.com', meta: '{"v":2}'};

            const steps = planOptimisticRowUpdates(pkVal, originals, changes, columnsMeta);

            expect(steps).toEqual([
                {
                    colName: 'name',
                    newVal: 'Alicia',
                    expectedValues: {name: 'Alice', email: 'a@example.com'},
                },
                {
                    colName: 'email',
                    newVal: 'alicia@example.com',
                    expectedValues: {name: 'Alicia', email: 'a@example.com'},
                },
                {
                    colName: 'meta',
                    newVal: '{"v":2}',
                    expectedValues: {name: 'Alicia', email: 'alicia@example.com'},
                },
            ]);
        });

        it('drops expectedValues when editing only non-comparable JSON columns', () => {
            const steps = planOptimisticRowUpdates(
                {id: 1},
                {meta: '{"v":1}'},
                {meta: '{"v":2}'},
                columnsMeta,
            );
            expect(steps).toEqual([
                {colName: 'meta', newVal: '{"v":2}', expectedValues: undefined},
            ]);
        });

        it('drops a column from subsequent expectedValues once updated to DEFAULT', () => {
            const steps = planOptimisticRowUpdates(
                {id: 1},
                {name: 'Alice', email: 'a@example.com'},
                {name: USE_DEFAULT_SENTINEL, email: 'b@example.com'},
                columnsMeta,
            );
            expect(steps[0]).toEqual({
                colName: 'email',
                newVal: 'b@example.com',
                expectedValues: {name: 'Alice', email: 'a@example.com'},
            });
            expect(steps[1]).toEqual({
                colName: 'name',
                newVal: USE_DEFAULT_SENTINEL,
                expectedValues: {name: 'Alice', email: 'b@example.com'},
            });
        });
    });

    describe('buildSelectRowByPkSql', () => {
        it('quotes identifiers with plugin capabilities and formats NULL/booleans cleanly', () => {
            const pluginCaps = {
                identifier_quote: '`',
                sql_dialect: 'mysql',
            } as DriverCapabilities;

            expect(
                buildSelectRowByPkSql('users', {tenant_id: null, id: 7}, pluginCaps, 'app'),
            ).toBe('SELECT * FROM `app`.`users` WHERE `id` = 7 AND `tenant_id` IS NULL LIMIT 1');

            const customQuoteCaps = {
                identifier_quote: '"',
                sql_dialect: 'postgres',
            } as DriverCapabilities;
            expect(
                buildSelectRowByPkSql('items', {active: true, code: "a'b"}, customQuoteCaps),
            ).toBe(`SELECT * FROM "items" WHERE "active" = TRUE AND "code" = 'a''b' LIMIT 1`);
        });
    });

    describe('valuesEqualForConflictCheck and buildRowOriginalValues', () => {
        it('compares scalar values safely across stringified numbers and nulls', () => {
            expect(valuesEqualForConflictCheck(42, '42')).toBe(true);
            expect(valuesEqualForConflictCheck(null, null)).toBe(true);
            expect(valuesEqualForConflictCheck(null, 'x')).toBe(false);
            expect(valuesEqualForConflictCheck('Alice', 'Bob')).toBe(false);
        });

        it('reads loaded values case-insensitively when needed', () => {
            expect(buildRowOriginalValues(['ID', 'Name'], [1, 'Alice'], ['id', 'name'])).toEqual({
                id: 1,
                name: 'Alice',
            });
        });
    });

    describe('saveGridEditsWithConflictHandling', () => {
        const nativeCaps = {
            sql_dialect: 'sqlite',
            optimistic_concurrency: true,
        } as DriverCapabilities;

        it('saves non-conflicting rows and isolates conflicting + deleted rows', async () => {
            const runUpdate = vi.fn(async ({pkMap, expectedValues}) => {
                expect(expectedValues).toBeDefined();
                const id = pkMap['id'];
                if (id === 1) return 1; // clean
                return 0; // id=2 modified on server, id=3 deleted on server
            });
            const inspectRow = vi.fn(async (pkMap: Record<string, unknown>) => {
                if (pkMap['id'] === 2) {
                    return {deleted: false, row: {id: 2, name: 'ServerBob'}};
                }
                if (pkMap['id'] === 3) {
                    return {deleted: true, row: null};
                }
                return null;
            });

            const result = await saveGridEditsWithConflictHandling({
                rows: [
                    {
                        rowKey: '{"id":1}',
                        pkVal: {id: 1},
                        changes: {name: 'Alicia'},
                        originalValues: {name: 'Alice'},
                    },
                    {
                        rowKey: '{"id":2}',
                        pkVal: {id: 2},
                        changes: {name: 'MyBob'},
                        originalValues: {name: 'Bob'},
                    },
                    {
                        rowKey: '{"id":3}',
                        pkVal: {id: 3},
                        changes: {name: 'MyCharlie'},
                        originalValues: {name: 'Charlie'},
                    },
                ],
                isKeyless: false,
                capabilities: nativeCaps,
                columnsMeta: [col('id', 'integer'), col('name', 'text')],
                runUpdate,
                inspectRow,
            });

            expect(result.savedRowKeys).toEqual(['{"id":1}']);
            expect(result.conflicts).toEqual([
                {
                    rowKey: '{"id":2}',
                    pkVal: {id: 2},
                    kind: 'modified',
                    allChanges: {name: 'MyBob'},
                    cells: [
                        {
                            colName: 'name',
                            originalValue: 'Bob',
                            editedValue: 'MyBob',
                            serverValue: 'ServerBob',
                        },
                    ],
                },
                {
                    rowKey: '{"id":3}',
                    pkVal: {id: 3},
                    kind: 'deleted',
                    allChanges: {name: 'MyCharlie'},
                    cells: [
                        {
                            colName: 'name',
                            originalValue: 'Charlie',
                            editedValue: 'MyCharlie',
                            serverValue: undefined,
                        },
                    ],
                },
            ]);
        });

        it('preflights generic-SQL plugin drivers lacking native optimistic_concurrency before updating', async () => {
            const sqlPluginCaps = {
                sql_dialect: 'postgres',
                identifier_quote: '`',
                optimistic_concurrency: false,
            } as DriverCapabilities;

            const runUpdate = vi.fn(async () => 1);
            const inspectRow = vi.fn(async (pkMap: Record<string, unknown>) => {
                if (pkMap['id'] === 1) return {deleted: false, row: {id: 1, name: 'Alice'}};
                return {deleted: false, row: {id: 2, name: 'OtherUser'}};
            });

            const result = await saveGridEditsWithConflictHandling({
                rows: [
                    {
                        rowKey: '{"id":1}',
                        pkVal: {id: 1},
                        changes: {name: 'Alicia'},
                        originalValues: {name: 'Alice'},
                    },
                    {
                        rowKey: '{"id":2}',
                        pkVal: {id: 2},
                        changes: {name: 'Bobby'},
                        originalValues: {name: 'Bob'},
                    },
                ],
                isKeyless: false,
                capabilities: sqlPluginCaps,
                columnsMeta: [col('id', 'integer'), col('name', 'text')],
                runUpdate,
                inspectRow,
            });

            expect(runUpdate).toHaveBeenCalledTimes(1);
            expect(runUpdate).toHaveBeenCalledWith(
                expect.objectContaining({pkMap: {id: 1}, colName: 'name', newVal: 'Alicia'}),
            );
            expect(result.savedRowKeys).toEqual(['{"id":1}']);
            expect(result.conflicts).toHaveLength(1);
            expect(result.conflicts[0]).toMatchObject({
                rowKey: '{"id":2}',
                kind: 'modified',
            });
        });

        it('falls back cleanly for non-comparable JSON edits while still catching deleted rows', async () => {
            const runUpdate = vi.fn(async ({pkMap, expectedValues}) => {
                expect(expectedValues).toBeUndefined();
                return pkMap['id'] === 1 ? 1 : 0;
            });
            const inspectRow = vi.fn(async () => ({deleted: true, row: null}));

            const result = await saveGridEditsWithConflictHandling({
                rows: [
                    {
                        rowKey: '{"id":1}',
                        pkVal: {id: 1},
                        changes: {meta: '{"k":2}'},
                        originalValues: {meta: '{"k":1}'},
                    },
                    {
                        rowKey: '{"id":2}',
                        pkVal: {id: 2},
                        changes: {meta: '{"k":3}'},
                        originalValues: {meta: '{"k":1}'},
                    },
                ],
                isKeyless: false,
                capabilities: nativeCaps,
                columnsMeta: [col('id', 'integer'), col('meta', 'jsonb')],
                runUpdate,
                inspectRow,
            });

            expect(result.savedRowKeys).toEqual(['{"id":1}']);
            expect(result.conflicts).toHaveLength(1);
            expect(result.conflicts[0]?.kind).toBe('deleted');
            expect(result.errors).toEqual([]);
        });

        it('continues independent rows after a row error and refuses unguarded updates if inspection fails', async () => {
            const runUpdate = vi.fn(async ({pkMap}) => {
                if (pkMap['id'] === 1) throw new Error('constraint violation');
                return 1;
            });

            const nativeRes = await saveGridEditsWithConflictHandling({
                rows: [
                    {
                        rowKey: '{"id":1}',
                        pkVal: {id: 1},
                        changes: {name: 'Bad'},
                        originalValues: {name: 'Alice'},
                    },
                    {
                        rowKey: '{"id":2}',
                        pkVal: {id: 2},
                        changes: {name: 'Good'},
                        originalValues: {name: 'Bob'},
                    },
                ],
                isKeyless: false,
                capabilities: nativeCaps,
                columnsMeta: [col('id', 'integer'), col('name', 'text')],
                runUpdate,
            });
            expect(nativeRes.savedRowKeys).toEqual(['{"id":2}']);
            expect(nativeRes.errors).toEqual([
                {rowKey: '{"id":1}', message: 'constraint violation'},
            ]);

            const pluginRunUpdate = vi.fn(async () => 1);
            const pluginRes = await saveGridEditsWithConflictHandling({
                rows: [
                    {
                        rowKey: '{"id":1}',
                        pkVal: {id: 1},
                        changes: {name: 'Edit'},
                        originalValues: {name: 'Alice'},
                    },
                ],
                isKeyless: false,
                capabilities: {
                    sql_dialect: 'postgres',
                    optimistic_concurrency: false,
                } as DriverCapabilities,
                columnsMeta: [col('id', 'integer'), col('name', 'text')],
                runUpdate: pluginRunUpdate,
                inspectRow: async () => null,
            });
            expect(pluginRunUpdate).not.toHaveBeenCalled();
            expect(pluginRes.savedRowKeys).toEqual([]);
            expect(pluginRes.errors).toHaveLength(1);
        });
    });

    describe('captureStagedOriginalValue and releaseStagedOriginalValue', () => {
        it('preserves initially captured values across grid refreshes until released', () => {
            const tabOriginals = new Map<string, Record<string, unknown>>();
            const rowKey = '{"id":1}';

            // Initial grid load has Alice ('A'). User stages edit to Bob ('B').
            captureStagedOriginalValue({
                tabOriginals,
                rowKey,
                pkVal: {id: 1},
                colName: 'name',
                result: {columns: ['id', 'name'], rows: [[1, 'Alice']]},
                keyColumns: ['id'],
            });
            expect(tabOriginals.get(rowKey)).toEqual({name: 'Alice'});

            // Grid refreshes after Skip or mixed-success dismissal showing server value 'Carol' ('C').
            // Re-staging or inspecting must NOT overwrite original 'Alice' with 'Carol'.
            captureStagedOriginalValue({
                tabOriginals,
                rowKey,
                pkVal: {id: 1},
                colName: 'name',
                result: {columns: ['id', 'name'], rows: [[1, 'Carol']]},
                keyColumns: ['id'],
            });
            expect(tabOriginals.get(rowKey)).toEqual({name: 'Alice'});

            // Explicit discard releases the cached column so future edits rebase onto Carol.
            releaseStagedOriginalValue(tabOriginals, rowKey, 'name');
            expect(tabOriginals.has(rowKey)).toBe(false);

            captureStagedOriginalValue({
                tabOriginals,
                rowKey,
                pkVal: {id: 1},
                colName: 'name',
                result: {columns: ['id', 'name'], rows: [[1, 'Carol']]},
                keyColumns: ['id'],
            });
            expect(tabOriginals.get(rowKey)).toEqual({name: 'Carol'});
        });
    });

    describe('capturePendingOriginalValue, releasePendingOriginalValue, and mergeConflictOriginals', () => {
        it('manages provider-owned pendingOriginalValues immutably across stage, refresh, conflict, and release', () => {
            const rowKey = '{"id":1}';
            let originals = capturePendingOriginalValue(undefined, {
                rowKey,
                pkVal: {id: 1},
                colName: 'name',
                result: {columns: ['id', 'name'], rows: [[1, 'Alice']]},
                keyColumns: ['id'],
            });
            expect(originals).toEqual({[rowKey]: {name: 'Alice'}});

            // Subsequent stage after grid refresh to Carol must preserve Alice.
            originals = capturePendingOriginalValue(originals, {
                rowKey,
                pkVal: {id: 1},
                colName: 'name',
                result: {columns: ['id', 'name'], rows: [[1, 'Carol']]},
                keyColumns: ['id'],
            });
            expect(originals).toEqual({[rowKey]: {name: 'Alice'}});

            // Conflict fallback fills missing columns without overwriting existing ones.
            originals = mergeConflictOriginals(originals, [
                {
                    rowKey,
                    pkVal: {id: 1},
                    kind: 'modified',
                    allChanges: {name: 'Bob', email: 'bob@example.com'},
                    cells: [
                        {
                            colName: 'name',
                            originalValue: 'Carol',
                            editedValue: 'Bob',
                            serverValue: 'Carol',
                        },
                        {
                            colName: 'email',
                            originalValue: 'alice@example.com',
                            editedValue: 'bob@example.com',
                            serverValue: 'carol@example.com',
                        },
                    ],
                },
            ]);
            expect(originals).toEqual({
                [rowKey]: {name: 'Alice', email: 'alice@example.com'},
            });

            // Releasing one column keeps the other; releasing the last collapses the map to undefined.
            originals = releasePendingOriginalValue(originals, rowKey, 'name');
            expect(originals).toEqual({[rowKey]: {email: 'alice@example.com'}});
            originals = releasePendingOriginalValue(originals, rowKey, 'email');
            expect(originals).toBeUndefined();
        });
    });

    describe('capturePendingOriginalValueCopies and keepPendingOriginalValues', () => {
        const result = {
            columns: ['id', 'name'],
            rows: [[1, 'Annie']],
        };
        const capture = (current?: Record<string, Record<string, unknown>>) =>
            capturePendingOriginalValueCopies(current, {
                rowKeys: ['{"id":1}', 'copy'],
                pkVal: {id: 1},
                colName: 'name',
                result,
                keyColumns: ['id'],
            });

        it('gives every copy the loaded value', () => {
            expect(capture()).toEqual({'{"id":1}': {name: 'Annie'}, copy: {name: 'Annie'}});
        });

        it('prefers the value captured on another copy before a refresh', () => {
            const current = {copy: {name: 'Ann', total: 1}};
            expect(capture(current)).toEqual({
                '{"id":1}': {name: 'Ann'},
                copy: {name: 'Ann', total: 1},
            });
            expect(current).toEqual({copy: {name: 'Ann', total: 1}});
        });

        it('keeps only the values of cells that are still pending', () => {
            const current = {a: {name: 'Ann', total: 1}, b: {name: 'Bob'}};
            expect(keepPendingOriginalValues(current, {a: {changes: {name: 'Anna'}}})).toEqual({
                a: {name: 'Ann'},
            });
            expect(keepPendingOriginalValues(current, {})).toBeUndefined();
            expect(keepPendingOriginalValues(undefined, {})).toBeUndefined();
        });
    });

    describe('non-record primary key and prototype-named columns', () => {
        it('does not throw when pkVal is a scalar value', () => {
            const steps = planOptimisticRowUpdates(
                'North' as unknown as Record<string, unknown>,
                {revenue: 100},
                {revenue: 150},
            );
            expect(steps).toEqual([
                {colName: 'revenue', newVal: 150, expectedValues: {revenue: 100}},
            ]);
            expect(
                buildSelectRowByPkSql(
                    'sales',
                    'North' as unknown as Record<string, unknown>,
                    'postgres',
                    'public',
                ),
            ).toBeNull();
        });

        it('uses own-property checks so prototype-named columns keep expected values', () => {
            const steps = planOptimisticRowUpdates({id: 1}, {toString: 'old'}, {toString: 'new'});
            expect(steps).toEqual([
                {colName: 'toString', newVal: 'new', expectedValues: {toString: 'old'}},
            ]);
        });
    });
});
