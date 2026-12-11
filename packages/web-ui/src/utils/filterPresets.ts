import {isFilterComplete, type FilterCombinator, type StructuredFilter} from './filterBar';
import {sanitizeFilter, tableLayoutScope} from './tableLayout';

/** Most presets one table keeps (matches the conditional formatting rule cap). */
export const MAX_FILTER_PRESETS_PER_TABLE = 20;

/** Stay under the backend ui_state 64 KB value cap. */
export const MAX_FILTER_PRESETS_BYTES = 56 * 1024;

export const MAX_FILTER_PRESET_NAME_LENGTH = 80;

/** A named structured filter set of one table (#1708). */
export interface FilterPreset {
    id: string;
    name: string;
    /** Every complete condition, disabled ones included. */
    filters: StructuredFilter[];
    combinator: FilterCombinator;
}

/**
 * Every preset, keyed by connection id and then by table (see {@link filterPresetsScope}).
 * One UI state key holds them all: the store loads only registered keys at startup.
 */
export type StoredFilterPresets = Record<string, Record<string, FilterPreset[]>>;

export type PresetNameError = 'empty' | 'tooLong' | 'duplicate';

/**
 * Why a preset change was not saved; a failed backend write rejects instead.
 * `loading` and `loadFailed`: the stored presets were not read yet, or could not
 * be, so a write could replace presets this window never saw. `conflict`: other
 * windows kept changing the presets and every attempt to save on top lost.
 */
export type FilterPresetError =
    | PresetNameError
    | 'noFilters'
    | 'limit'
    | 'tooLarge'
    | 'notFound'
    | 'loading'
    | 'loadFailed'
    | 'conflict';

const ERROR_KEYS: Record<FilterPresetError, string> = {
    empty: 'toolbar.filterPresets.errorEmpty',
    tooLong: 'toolbar.filterPresets.errorTooLong',
    duplicate: 'toolbar.filterPresets.errorDuplicate',
    noFilters: 'toolbar.filterPresets.errorNoFilters',
    limit: 'toolbar.filterPresets.errorLimit',
    tooLarge: 'toolbar.filterPresets.errorTooLarge',
    notFound: 'toolbar.filterPresets.errorNotFound',
    loading: 'toolbar.filterPresets.errorLoading',
    loadFailed: 'toolbar.filterPresets.errorLoadFailed',
    conflict: 'toolbar.filterPresets.errorConflict',
};

/** Where a table's presets live: its database, schema and name. */
export const filterPresetsScope = tableLayoutScope;

/**
 * The database and schema that scope the active table's presets. In the flat
 * multi-database layout the connection's database is only the first selected
 * one, so it changes with the selection and would move every table's presets;
 * there the table is identified by the database its queries run on. Other
 * layouts keep the connection's database and the table's schema.
 */
export function filterPresetsLocation(
    flatMultiDatabase: boolean,
    connectionDatabase: string | null,
    querySchema: string | null,
): {database: string | null; schema: string | null} {
    return flatMultiDatabase
        ? {database: querySchema, schema: null}
        : {database: connectionDatabase, schema: querySchema};
}

export function getTableFilterPresets(
    stored: StoredFilterPresets,
    connectionId: string,
    scope: string,
): FilterPreset[] {
    return stored[connectionId]?.[scope] ?? [];
}

/** Replaces a table's presets, returning new storage; empty tables and connections are dropped. */
export function setTableFilterPresets(
    stored: StoredFilterPresets,
    connectionId: string,
    scope: string,
    presets: readonly FilterPreset[],
): StoredFilterPresets {
    const tables = Object.fromEntries(
        Object.entries({
            ...stored[connectionId],
            [scope]: presets.slice(0, MAX_FILTER_PRESETS_PER_TABLE),
        }).filter(([, list]) => list.length > 0),
    );
    return Object.fromEntries(
        Object.entries({...stored, [connectionId]: tables}).filter(
            ([, connectionTables]) => Object.keys(connectionTables).length > 0,
        ),
    );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The conditions a preset keeps: complete ones with a column, enabled or not. */
function savableFilters(filters: readonly StructuredFilter[]): StructuredFilter[] {
    return filters.filter((filter) => filter.column !== '' && isFilterComplete(filter));
}

/** A stored preset read defensively, or null when it is malformed or has no condition. */
function sanitizePreset(value: unknown): FilterPreset | null {
    if (!isRecord(value)) return null;
    const {id, name, filters, combinator} = value;
    if (typeof id !== 'string' || id.length === 0) return null;
    if (typeof name !== 'string' || name.trim().length === 0) return null;
    if (!Array.isArray(filters)) return null;
    const cleaned = savableFilters(
        filters.map(sanitizeFilter).filter((filter): filter is StructuredFilter => filter !== null),
    );
    if (cleaned.length === 0) return null;
    return {
        id,
        name: name.trim().slice(0, MAX_FILTER_PRESET_NAME_LENGTH),
        filters: cleaned,
        combinator: combinator === 'OR' ? 'OR' : 'AND',
    };
}

/** Reads the stored value defensively: anything malformed is skipped instead of thrown on. */
export function sanitizeFilterPresets(value: unknown): StoredFilterPresets {
    if (!isRecord(value)) return {};
    const stored: StoredFilterPresets = {};
    for (const [connectionId, tables] of Object.entries(value)) {
        if (!isRecord(tables)) continue;
        for (const [scope, list] of Object.entries(tables)) {
            if (!Array.isArray(list)) continue;
            const ids = new Set<string>();
            const presets: FilterPreset[] = [];
            for (const item of list) {
                const preset = sanitizePreset(item);
                if (!preset || ids.has(preset.id)) continue;
                ids.add(preset.id);
                presets.push(preset);
                if (presets.length === MAX_FILTER_PRESETS_PER_TABLE) break;
            }
            if (presets.length === 0) continue;
            stored[connectionId] = {...stored[connectionId], [scope]: presets};
        }
    }
    return stored;
}

/** Whether the filter set has at least one complete condition to save. */
export function canSaveFilterPreset(filters: readonly StructuredFilter[]): boolean {
    return savableFilters(filters).length > 0;
}

export function isFilterPresetLimitReached(presets: readonly FilterPreset[]): boolean {
    return presets.length >= MAX_FILTER_PRESETS_PER_TABLE;
}

/**
 * Checks a preset name against the table's other presets. Names compare trimmed
 * and case-insensitively; `ignoreId` skips the preset being renamed.
 */
export function validateFilterPresetName(
    presets: readonly FilterPreset[],
    name: string,
    ignoreId?: string,
): PresetNameError | null {
    const trimmed = name.trim();
    if (trimmed.length === 0) return 'empty';
    if (trimmed.length > MAX_FILTER_PRESET_NAME_LENGTH) return 'tooLong';
    const lower = trimmed.toLocaleLowerCase();
    const taken = presets.some(
        (preset) => preset.id !== ignoreId && preset.name.toLocaleLowerCase() === lower,
    );
    return taken ? 'duplicate' : null;
}

/** A new preset from the current filters; incomplete conditions are left out. */
export function createFilterPreset(
    name: string,
    filters: readonly StructuredFilter[],
    combinator: FilterCombinator,
): FilterPreset {
    return {
        id: `preset-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: name.trim(),
        filters: savableFilters(filters).map((filter) => ({...filter})),
        combinator,
    };
}

export function renameFilterPreset(
    presets: readonly FilterPreset[],
    id: string,
    name: string,
): FilterPreset[] {
    return presets.map((preset) => (preset.id === id ? {...preset, name: name.trim()} : preset));
}

export function deleteFilterPreset(presets: readonly FilterPreset[], id: string): FilterPreset[] {
    return presets.filter((preset) => preset.id !== id);
}

/**
 * The preset's conditions with fresh ids, so applying it twice never reuses
 * the ids of rows already on screen.
 */
export function filtersFromPreset(preset: FilterPreset): StructuredFilter[] {
    return preset.filters.map((filter, index) => ({
        ...filter,
        id: `filter-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
    }));
}

/** Whether the stored presets fit in one UI state value. */
export function fitsFilterPresetStorage(
    stored: StoredFilterPresets,
    maxBytes = MAX_FILTER_PRESETS_BYTES,
): boolean {
    return new TextEncoder().encode(JSON.stringify(stored)).length <= maxBytes;
}

/** The translated message of a preset error. */
export function getFilterPresetErrorMessage(
    error: FilterPresetError,
    t: (key: string, options?: Record<string, unknown>) => string,
): string {
    const max =
        error === 'tooLong'
            ? MAX_FILTER_PRESET_NAME_LENGTH
            : error === 'limit'
              ? MAX_FILTER_PRESETS_PER_TABLE
              : undefined;
    return t(ERROR_KEYS[error], max === undefined ? undefined : {max});
}
