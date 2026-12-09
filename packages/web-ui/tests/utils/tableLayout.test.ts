import {describe, expect, it} from 'vitest';
import {
    applyLayoutColumnWidths,
    getTableLayout,
    hiddenIndicesToNames,
    isTableLayoutEmpty,
    reconcileStructuredFilters,
    resolveLayoutHiddenColumns,
    sanitizeSortClauseForColumns,
    sanitizeTableLayouts,
    setTableLayout,
    tableLayoutScope,
    updateTableLayout,
    type StoredTableLayouts,
    type TableLayout,
} from '@/utils/tableLayout';
import {DATA_GRID_MAX_COLUMN_WIDTH, DATA_GRID_MIN_COLUMN_WIDTH} from '@/utils/dataGrid';
import type {StructuredFilter} from '@/utils/filterBar';

describe('tableLayout', () => {
    describe('tableLayoutScope', () => {
        it('keys uniquely by database, schema, and table without leaking across scopes', () => {
            const scopes = new Set([
                tableLayoutScope('db1', 'public', 'users'),
                tableLayoutScope('db2', 'public', 'users'),
                tableLayoutScope('db1', 'audit', 'users'),
                tableLayoutScope('db1', null, 'users'),
                tableLayoutScope(null, 'public', 'users'),
                tableLayoutScope(null, null, 'users'),
                tableLayoutScope(null, null, 'orders'),
            ]);
            expect(scopes.size).toBe(7);
        });

        it('normalizes undefined and null identically', () => {
            expect(tableLayoutScope(undefined, undefined, 'users')).toBe(
                tableLayoutScope(null, null, 'users'),
            );
        });
    });

    describe('sanitizeTableLayouts', () => {
        it('returns empty object for non-objects', () => {
            expect(sanitizeTableLayouts(null)).toEqual({});
            expect(sanitizeTableLayouts('invalid')).toEqual({});
            expect(sanitizeTableLayouts([])).toEqual({});
        });

        it('clamps widths, deduplicates hidden columns, and drops malformed entries', () => {
            const scope = tableLayoutScope('app', 'public', 'orders');
            const raw = {
                'conn-1': {
                    [scope]: {
                        hiddenColumns: ['secret', 'secret', '', 42, 'notes'],
                        columnWidths: {
                            id: 10,
                            name: 99999,
                            status: 145.6,
                            bad: Number.NaN,
                            '': 100,
                        },
                        sortClause: '  created_at DESC  ',
                        structuredFilters: [
                            {
                                id: 'f1',
                                column: 'status',
                                operator: '=',
                                value: 'open',
                                enabled: true,
                            },
                            {id: '', column: 'bad', operator: '=', value: 'x'},
                            {id: 'f2', column: 'bad', operator: 'BOGUS', value: 'x'},
                        ],
                        filterCombinator: 'OR',
                        updatedAt: 12345,
                    },
                    emptyScope: {
                        hiddenColumns: [],
                        columnWidths: {},
                        sortClause: '   ',
                        structuredFilters: [],
                    },
                },
                'conn-empty': {
                    invalid: 'not-an-object',
                },
            };

            const sanitized = sanitizeTableLayouts(raw);
            expect(Object.keys(sanitized)).toEqual(['conn-1']);
            expect(sanitized['conn-1'][scope]).toEqual({
                hiddenColumns: ['secret', 'notes'],
                columnWidths: {
                    id: DATA_GRID_MIN_COLUMN_WIDTH,
                    name: DATA_GRID_MAX_COLUMN_WIDTH,
                    status: 146,
                },
                sortClause: 'created_at DESC',
                structuredFilters: [
                    {id: 'f1', column: 'status', operator: '=', value: 'open', enabled: true},
                ],
                filterCombinator: 'OR',
                updatedAt: 12345,
            });
        });
    });

    describe('setTableLayout & updateTableLayout', () => {
        it('isolates layouts by connection and scope and merges patches', () => {
            const s1 = tableLayoutScope('db1', 'public', 'users');
            const s2 = tableLayoutScope('db1', 'public', 'orders');

            let stored: StoredTableLayouts = {};
            stored = updateTableLayout(stored, 'conn-1', s1, {hiddenColumns: ['email']}, 100);
            stored = updateTableLayout(stored, 'conn-1', s1, {sortClause: 'id DESC'}, 200);
            stored = updateTableLayout(stored, 'conn-2', s1, {sortClause: 'name ASC'}, 300);

            expect(getTableLayout(stored, 'conn-1', s1)).toEqual({
                hiddenColumns: ['email'],
                sortClause: 'id DESC',
                updatedAt: 200,
            });
            expect(getTableLayout(stored, 'conn-1', s2)).toBeNull();
            expect(getTableLayout(stored, 'conn-2', s1)?.sortClause).toBe('name ASC');
        });

        it('drops a table and connection when all fields are cleared', () => {
            const scope = tableLayoutScope(null, null, 'users');
            let stored = updateTableLayout({}, 'conn-1', scope, {sortClause: 'id ASC'}, 100);
            expect(isTableLayoutEmpty(getTableLayout(stored, 'conn-1', scope))).toBe(false);

            stored = updateTableLayout(stored, 'conn-1', scope, {sortClause: ''}, 200);
            expect(stored).toEqual({});
        });

        it('evicts the oldest layouts when exceeding maxBytes while keeping the new entry', () => {
            const sOld = tableLayoutScope('db', 'public', 'old_table');
            const sMid = tableLayoutScope('db', 'public', 'mid_table');
            const sNew = tableLayoutScope('db', 'public', 'new_table');

            let stored: StoredTableLayouts = {};
            stored = setTableLayout(stored, 'c1', sOld, {sortClause: 'id ASC', updatedAt: 10});
            stored = setTableLayout(stored, 'c1', sMid, {sortClause: 'id DESC', updatedAt: 20});

            const after = setTableLayout(
                stored,
                'c1',
                sNew,
                {sortClause: 'created_at DESC', updatedAt: 30},
                180,
            );

            expect(getTableLayout(after, 'c1', sNew)).not.toBeNull();
            expect(getTableLayout(after, 'c1', sOld)).toBeNull();
        });

        it('rejects a single oversized layout without evicting existing entries', () => {
            const sExisting = tableLayoutScope('db', 'public', 'users');
            const sHuge = tableLayoutScope('db', 'public', 'huge');
            const stored = setTableLayout({}, 'c1', sExisting, {
                sortClause: 'id ASC',
                updatedAt: 10,
            });

            const after = setTableLayout(
                stored,
                'c1',
                sHuge,
                {
                    structuredFilters: [
                        {id: 'f1', column: 'body', operator: '=', value: 'x'.repeat(500)},
                    ],
                    updatedAt: 20,
                },
                200,
            );

            expect(after).toBe(stored);
            expect(getTableLayout(after, 'c1', sExisting)?.sortClause).toBe('id ASC');
            expect(getTableLayout(after, 'c1', sHuge)).toBeNull();
        });

        it('preserves all 51 AND filters on round-trip without silently truncating the last condition', () => {
            const scope = tableLayoutScope('app', 'public', 'orders');
            const filters: StructuredFilter[] = [
                ...Array.from({length: 50}, (_, i) => ({
                    id: `f-${i}`,
                    column: `col_${i}`,
                    operator: '=' as const,
                    value: String(i),
                    enabled: true,
                })),
                {
                    id: 'f-status',
                    column: 'status',
                    operator: '=' as const,
                    value: 'paid',
                    enabled: true,
                },
            ];

            const stored = updateTableLayout(
                {},
                'conn-1',
                scope,
                {structuredFilters: filters, filterCombinator: 'AND'},
                1000,
            );
            const roundTripped = sanitizeTableLayouts(JSON.parse(JSON.stringify(stored)));
            const layout = getTableLayout(roundTripped, 'conn-1', scope);

            expect(layout?.structuredFilters).toHaveLength(51);
            expect(layout?.structuredFilters?.[50]).toEqual({
                id: 'f-status',
                column: 'status',
                operator: '=',
                value: 'paid',
                enabled: true,
            });
            expect(layout?.filterCombinator).toBe('AND');
        });
    });

    describe('resolveLayoutHiddenColumns & hiddenIndicesToNames', () => {
        it('drops removed columns silently and shows newly added columns', () => {
            const layout: TableLayout = {hiddenColumns: ['removed_col', 'secret']};
            const columns = ['id', 'secret', 'new_col'];
            const resolved = resolveLayoutHiddenColumns(layout, columns);
            expect([...resolved]).toEqual([1]);
        });

        it('hides nothing if saved hidden columns would hide every remaining column', () => {
            const layout: TableLayout = {hiddenColumns: ['id', 'name']};
            expect(resolveLayoutHiddenColumns(layout, ['id', 'name']).size).toBe(0);
        });

        it('converts hidden indices back to column names in column order', () => {
            expect(hiddenIndicesToNames(['a', 'b', 'c', 'd'], new Set([3, 1]))).toEqual(['b', 'd']);
        });
    });

    describe('applyLayoutColumnWidths', () => {
        it('applies saved widths, preserves gutter and new columns, and ignores removed columns', () => {
            const measured = {
                key: '1:id\u0000name\u0000new_col',
                widths: [48, 80, 120, 150],
            };
            const applied = applyLayoutColumnWidths(measured, ['id', 'name', 'new_col'], {
                name: 240,
                removed_col: 300,
            });
            expect(applied.widths).toEqual([48, 80, 240, 150]);
            expect(applied.resized).toBe(true);
        });

        it('returns the measured layout unchanged when no saved widths match current columns', () => {
            const measured = {key: '1:id', widths: [48, 80]};
            const applied = applyLayoutColumnWidths(measured, ['id'], {removed_col: 200});
            expect(applied).toBe(measured);
        });
    });

    describe('reconcileStructuredFilters', () => {
        it('disables filters targeting removed columns instead of breaking the query', () => {
            const filters: StructuredFilter[] = [
                {id: 'f1', column: 'status', operator: '=', value: 'active', enabled: true},
                {id: 'f2', column: 'deleted_col', operator: '=', value: 'x', enabled: true},
                {id: 'f3', column: 'already_off', operator: '=', value: 'y', enabled: false},
            ];
            const result = reconcileStructuredFilters(filters, ['id', 'status']);
            expect(result.changed).toBe(true);
            expect(result.filters).toEqual([
                {id: 'f1', column: 'status', operator: '=', value: 'active', enabled: true},
                {id: 'f2', column: 'deleted_col', operator: '=', value: 'x', enabled: false},
                {id: 'f3', column: 'already_off', operator: '=', value: 'y', enabled: false},
            ]);
        });

        it('reports changed=false when all enabled filters target existing columns', () => {
            const filters: StructuredFilter[] = [
                {id: 'f1', column: 'status', operator: '=', value: 'active', enabled: true},
            ];
            const result = reconcileStructuredFilters(filters, ['id', 'status']);
            expect(result.changed).toBe(false);
            expect(result.filters).toEqual(filters);
        });
    });

    describe('sanitizeSortClauseForColumns', () => {
        it('keeps terms for existing columns and drops removed columns across quoting styles', () => {
            expect(
                sanitizeSortClauseForColumns('"created_at" DESC, `removed_col` ASC, [status] ASC', [
                    'id',
                    'created_at',
                    'status',
                ]),
            ).toBe('"created_at" DESC, [status] ASC');
        });

        it('returns empty string when every sorted column was removed', () => {
            expect(sanitizeSortClauseForColumns('old_col DESC', ['id', 'name'])).toBe('');
        });

        it('keeps case-insensitive unquoted names, Unicode identifiers, expressions, and positional terms', () => {
            expect(
                sanitizeSortClauseForColumns(
                    'NAME DESC, prénom ASC, 名前 DESC, lower(name) ASC, COALESCE(a, b) DESC, 1 DESC, removed_col ASC',
                    ['id', 'name', 'prénom', '名前'],
                ),
            ).toBe(
                'NAME DESC, prénom ASC, 名前 DESC, lower(name) ASC, COALESCE(a, b) DESC, 1 DESC',
            );
        });
    });
});
