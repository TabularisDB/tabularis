import {describe, expect, it} from 'vitest';
import {
    MAX_FILTER_PRESETS_PER_TABLE,
    MAX_FILTER_PRESET_NAME_LENGTH,
    canSaveFilterPreset,
    createFilterPreset,
    deleteFilterPreset,
    filterPresetsLocation,
    filterPresetsScope,
    filtersFromPreset,
    fitsFilterPresetStorage,
    getTableFilterPresets,
    isFilterPresetLimitReached,
    renameFilterPreset,
    sanitizeFilterPresets,
    setTableFilterPresets,
    validateFilterPresetName,
    type FilterPreset,
    type StoredFilterPresets,
} from '@/utils/filterPresets';
import type {StructuredFilter} from '@/utils/filterBar';

const filter = (overrides: Partial<StructuredFilter> = {}): StructuredFilter => ({
    id: 'f1',
    column: 'status',
    operator: '=',
    value: 'active',
    ...overrides,
});

const preset = (overrides: Partial<FilterPreset> = {}): FilterPreset => ({
    id: 'p1',
    name: 'Active',
    filters: [filter()],
    combinator: 'AND',
    ...overrides,
});

const SCOPE = filterPresetsScope('shop', 'public', 'orders');

describe('filterPresets', () => {
    describe('filterPresetsScope', () => {
        it('keys by database, schema and table without collisions', () => {
            const scopes = new Set([
                filterPresetsScope('db1', 'public', 'users'),
                filterPresetsScope('db2', 'public', 'users'),
                filterPresetsScope('db1', 'audit', 'users'),
                filterPresetsScope(null, null, 'users'),
                filterPresetsScope('a:b', null, 'c'),
                filterPresetsScope('a', 'b:c', 'd'),
            ]);
            expect(scopes.size).toBe(6);
        });
    });

    describe('getTableFilterPresets / setTableFilterPresets', () => {
        it('returns an empty list for unknown connections and tables', () => {
            expect(getTableFilterPresets({}, 'conn', SCOPE)).toEqual([]);
            expect(getTableFilterPresets({conn: {}}, 'conn', SCOPE)).toEqual([]);
        });

        it('stores presets per connection and table', () => {
            const other = filterPresetsScope('shop', 'public', 'users');
            let stored: StoredFilterPresets = {};
            stored = setTableFilterPresets(stored, 'conn', SCOPE, [preset()]);
            stored = setTableFilterPresets(stored, 'conn', other, [preset({id: 'p2'})]);
            stored = setTableFilterPresets(stored, 'conn2', SCOPE, [preset({id: 'p3'})]);
            expect(getTableFilterPresets(stored, 'conn', SCOPE).map((p) => p.id)).toEqual(['p1']);
            expect(getTableFilterPresets(stored, 'conn', other).map((p) => p.id)).toEqual(['p2']);
            expect(getTableFilterPresets(stored, 'conn2', SCOPE).map((p) => p.id)).toEqual(['p3']);
        });

        it('drops empty tables and connections', () => {
            const stored = setTableFilterPresets({}, 'conn', SCOPE, [preset()]);
            expect(setTableFilterPresets(stored, 'conn', SCOPE, [])).toEqual({});
        });

        it('caps the presets of one table', () => {
            const many = Array.from({length: MAX_FILTER_PRESETS_PER_TABLE + 3}, (_, i) =>
                preset({id: `p${i}`, name: `P${i}`}),
            );
            const stored = setTableFilterPresets({}, 'conn', SCOPE, many);
            expect(getTableFilterPresets(stored, 'conn', SCOPE)).toHaveLength(
                MAX_FILTER_PRESETS_PER_TABLE,
            );
        });

        it('does not mutate the input', () => {
            const stored = setTableFilterPresets({}, 'conn', SCOPE, [preset()]);
            const copy = structuredClone(stored);
            setTableFilterPresets(stored, 'conn', SCOPE, []);
            expect(stored).toEqual(copy);
        });
    });

    describe('sanitizeFilterPresets', () => {
        it('returns empty storage for non-objects', () => {
            expect(sanitizeFilterPresets(null)).toEqual({});
            expect(sanitizeFilterPresets('x')).toEqual({});
            expect(sanitizeFilterPresets([])).toEqual({});
        });

        it('keeps valid presets, disabled conditions and the OR combinator', () => {
            const value = {
                conn: {
                    [SCOPE]: [
                        preset({
                            combinator: 'OR',
                            filters: [filter(), filter({id: 'f2', enabled: false})],
                        }),
                    ],
                },
            };
            expect(sanitizeFilterPresets(value)).toEqual(value);
        });

        it('skips malformed presets and conditions', () => {
            const stored = sanitizeFilterPresets({
                conn: {
                    [SCOPE]: [
                        {id: '', name: 'x', filters: [filter()], combinator: 'AND'},
                        {id: 'p2', name: '   ', filters: [filter()], combinator: 'AND'},
                        {id: 'p3', name: 'No filters', filters: 'nope', combinator: 'AND'},
                        {id: 'p4', name: 'Bad op', filters: [filter({operator: 'DROP' as never})]},
                        {
                            id: 'p5',
                            name: 'Mixed',
                            filters: [filter(), {id: 1}, filter({id: 'f3', value: ''})],
                            combinator: 'XOR',
                        },
                    ],
                    other: 'not a list',
                },
                broken: 42,
            });
            expect(stored).toEqual({
                conn: {
                    [SCOPE]: [{id: 'p5', name: 'Mixed', filters: [filter()], combinator: 'AND'}],
                },
            });
        });

        it('drops duplicate ids and caps each table', () => {
            const list = [
                preset(),
                preset({name: 'Dup'}),
                ...Array.from({length: MAX_FILTER_PRESETS_PER_TABLE + 2}, (_, i) =>
                    preset({id: `x${i}`, name: `X${i}`}),
                ),
            ];
            const presets = getTableFilterPresets(
                sanitizeFilterPresets({conn: {[SCOPE]: list}}),
                'conn',
                SCOPE,
            );
            expect(presets).toHaveLength(MAX_FILTER_PRESETS_PER_TABLE);
            expect(presets.filter((p) => p.id === 'p1')).toHaveLength(1);
            expect(presets[0].name).toBe('Active');
        });

        it('trims and truncates names', () => {
            const long = 'n'.repeat(MAX_FILTER_PRESET_NAME_LENGTH + 10);
            const stored = sanitizeFilterPresets({
                conn: {[SCOPE]: [preset({name: '  Spaced  '}), preset({id: 'p2', name: long})]},
            });
            const names = getTableFilterPresets(stored, 'conn', SCOPE).map((p) => p.name);
            expect(names).toEqual(['Spaced', 'n'.repeat(MAX_FILTER_PRESET_NAME_LENGTH)]);
        });
    });

    describe('canSaveFilterPreset', () => {
        it('needs at least one complete condition', () => {
            expect(canSaveFilterPreset([])).toBe(false);
            expect(canSaveFilterPreset([filter({value: ''})])).toBe(false);
            expect(canSaveFilterPreset([filter({column: ''})])).toBe(false);
            expect(canSaveFilterPreset([filter({value: ''}), filter({id: 'f2'})])).toBe(true);
        });

        it('counts disabled and no-value conditions', () => {
            expect(canSaveFilterPreset([filter({enabled: false})])).toBe(true);
            expect(canSaveFilterPreset([filter({operator: 'IS NULL', value: ''})])).toBe(true);
        });
    });

    describe('isFilterPresetLimitReached', () => {
        it('is reached at the per-table cap', () => {
            const below = Array.from({length: MAX_FILTER_PRESETS_PER_TABLE - 1}, (_, i) =>
                preset({id: `p${i}`}),
            );
            expect(isFilterPresetLimitReached(below)).toBe(false);
            expect(isFilterPresetLimitReached([...below, preset({id: 'last'})])).toBe(true);
        });
    });

    describe('validateFilterPresetName', () => {
        const presets = [preset(), preset({id: 'p2', name: 'Recent'})];

        it('rejects empty and whitespace names', () => {
            expect(validateFilterPresetName(presets, '')).toBe('empty');
            expect(validateFilterPresetName(presets, '   ')).toBe('empty');
        });

        it('rejects names over the length limit', () => {
            const long = 'x'.repeat(MAX_FILTER_PRESET_NAME_LENGTH + 1);
            expect(validateFilterPresetName(presets, long)).toBe('tooLong');
            expect(
                validateFilterPresetName(presets, 'x'.repeat(MAX_FILTER_PRESET_NAME_LENGTH)),
            ).toBeNull();
        });

        it('rejects duplicates case-insensitively after trimming', () => {
            expect(validateFilterPresetName(presets, 'active')).toBe('duplicate');
            expect(validateFilterPresetName(presets, '  RECENT ')).toBe('duplicate');
            expect(validateFilterPresetName(presets, 'Archived')).toBeNull();
        });

        it('ignores the preset being renamed', () => {
            expect(validateFilterPresetName(presets, 'ACTIVE', 'p1')).toBeNull();
            expect(validateFilterPresetName(presets, 'Recent', 'p1')).toBe('duplicate');
        });
    });

    describe('createFilterPreset', () => {
        it('keeps complete conditions, disabled ones and the combinator', () => {
            const filters = [
                filter(),
                filter({id: 'f2', enabled: false}),
                filter({id: 'f3', value: ''}),
            ];
            const created = createFilterPreset('  Mine ', filters, 'OR');
            expect(created.name).toBe('Mine');
            expect(created.combinator).toBe('OR');
            expect(created.filters.map((f) => f.id)).toEqual(['f1', 'f2']);
            expect(created.filters[1].enabled).toBe(false);
            expect(created.id).toMatch(/^preset-/);
        });

        it('copies the conditions', () => {
            const filters = [filter()];
            const created = createFilterPreset('Mine', filters, 'AND');
            filters[0].value = 'changed';
            expect(created.filters[0].value).toBe('active');
        });

        it('creates distinct ids', () => {
            const a = createFilterPreset('A', [filter()], 'AND');
            const b = createFilterPreset('B', [filter()], 'AND');
            expect(a.id).not.toBe(b.id);
        });
    });

    describe('renameFilterPreset', () => {
        it('renames only the matching preset, trimmed', () => {
            const presets = [preset(), preset({id: 'p2', name: 'Other'})];
            const renamed = renameFilterPreset(presets, 'p2', '  New  ');
            expect(renamed.map((p) => p.name)).toEqual(['Active', 'New']);
            expect(presets[1].name).toBe('Other');
        });

        it('leaves the list unchanged for an unknown id', () => {
            const presets = [preset()];
            expect(renameFilterPreset(presets, 'nope', 'X')).toEqual(presets);
        });
    });

    describe('deleteFilterPreset', () => {
        it('removes only the matching preset', () => {
            const presets = [preset(), preset({id: 'p2'})];
            expect(deleteFilterPreset(presets, 'p1').map((p) => p.id)).toEqual(['p2']);
            expect(deleteFilterPreset(presets, 'nope')).toHaveLength(2);
            expect(presets).toHaveLength(2);
        });
    });

    describe('filtersFromPreset', () => {
        it('copies conditions with fresh unique ids', () => {
            const source = preset({
                filters: [filter(), filter({id: 'f2', enabled: false, column: 'total'})],
            });
            const filters = filtersFromPreset(source);
            expect(filters.map(({id: _id, ...rest}) => rest)).toEqual(
                source.filters.map(({id: _id, ...rest}) => rest),
            );
            expect(filters.map((f) => f.id)).not.toContain('f1');
            expect(new Set(filters.map((f) => f.id)).size).toBe(2);
        });
    });

    describe('fitsFilterPresetStorage', () => {
        it('accepts storage under the byte cap', () => {
            const stored = setTableFilterPresets({}, 'conn', SCOPE, [preset()]);
            expect(fitsFilterPresetStorage(stored)).toBe(true);
            expect(fitsFilterPresetStorage({})).toBe(true);
        });

        it('rejects storage over the byte cap, counting UTF-8 bytes', () => {
            const stored = setTableFilterPresets({}, 'conn', SCOPE, [
                preset({filters: [filter({value: 'é'.repeat(100)})]}),
            ]);
            const size = new TextEncoder().encode(JSON.stringify(stored)).length;
            expect(fitsFilterPresetStorage(stored, size)).toBe(true);
            expect(fitsFilterPresetStorage(stored, size - 1)).toBe(false);
        });
    });

    describe('filterPresetsLocation', () => {
        it('scopes by the query database in the flat multi-database layout', () => {
            // The connection database is the first selected one; it changes when the
            // selection does, the table's query database does not.
            const before = filterPresetsLocation(true, 'shop', 'billing');
            const after = filterPresetsLocation(true, 'analytics', 'billing');

            expect(before).toEqual({database: 'billing', schema: null});
            expect(filterPresetsScope(before.database, before.schema, 'orders')).toBe(
                filterPresetsScope(after.database, after.schema, 'orders'),
            );
        });

        it('keeps the database and schema in other layouts', () => {
            expect(filterPresetsLocation(false, 'shop', 'public')).toEqual({
                database: 'shop',
                schema: 'public',
            });
            expect(filterPresetsLocation(false, null, null)).toEqual({
                database: null,
                schema: null,
            });
        });
    });
});
