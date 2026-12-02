import {
    DATA_GRID_MAX_COLUMN_WIDTH,
    DATA_GRID_MIN_COLUMN_WIDTH,
    type LockedColumnWidths,
} from './dataGrid';
import type {FilterCombinator, FilterOperator, StructuredFilter} from './filterBar';
import {NO_HIDDEN_COLUMNS} from './hiddenColumns';

// Stay under the backend ui_state 64 KB value cap.
export const MAX_TABLE_LAYOUTS_BYTES = 56 * 1024;
export const MAX_LAYOUT_FILTERS_PER_TABLE = 50;

const VALID_OPERATORS: readonly FilterOperator[] = [
    '=',
    '!=',
    '>',
    '<',
    '>=',
    '<=',
    'LIKE',
    'NOT LIKE',
    'contains',
    'starts with',
    'ends with',
    'is empty',
    'is not empty',
    'IS NULL',
    'IS NOT NULL',
    'IN',
    'NOT IN',
    'BETWEEN',
];

export interface TableLayout {
    hiddenColumns?: string[];
    columnWidths?: Record<string, number>;
    sortClause?: string;
    structuredFilters?: StructuredFilter[];
    filterCombinator?: FilterCombinator;
    updatedAt?: number;
}

export type StoredTableLayouts = Record<string, Record<string, TableLayout>>;

export function tableLayoutScope(
    database: string | null | undefined,
    schema: string | null | undefined,
    table: string,
): string {
    return JSON.stringify([database ?? null, schema ?? null, table]);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function clampWidth(width: number): number {
    return Math.round(
        Math.min(DATA_GRID_MAX_COLUMN_WIDTH, Math.max(DATA_GRID_MIN_COLUMN_WIDTH, width)),
    );
}

function sanitizeFilter(value: unknown): StructuredFilter | null {
    if (!isRecord(value)) return null;
    const {id, column, operator, value: filterValue, value2, enabled, matchCase} = value;
    if (
        typeof id !== 'string' ||
        id.length === 0 ||
        typeof column !== 'string' ||
        typeof filterValue !== 'string' ||
        !VALID_OPERATORS.includes(operator as FilterOperator)
    ) {
        return null;
    }
    return {
        id,
        column,
        operator: operator as FilterOperator,
        value: filterValue,
        ...(typeof value2 === 'string' ? {value2} : {}),
        ...(typeof enabled === 'boolean' ? {enabled} : {}),
        ...(typeof matchCase === 'boolean' ? {matchCase} : {}),
    };
}

function sanitizeLayout(value: unknown): TableLayout | null {
    if (!isRecord(value)) return null;
    const layout: TableLayout = {};

    if (Array.isArray(value.hiddenColumns)) {
        const seen = new Set<string>();
        const hidden: string[] = [];
        for (const item of value.hiddenColumns) {
            if (typeof item === 'string' && item.length > 0 && !seen.has(item)) {
                seen.add(item);
                hidden.push(item);
            }
        }
        if (hidden.length > 0) layout.hiddenColumns = hidden;
    }

    if (isRecord(value.columnWidths)) {
        const widths: Record<string, number> = {};
        for (const [col, width] of Object.entries(value.columnWidths)) {
            if (col.length > 0 && typeof width === 'number' && Number.isFinite(width)) {
                widths[col] = clampWidth(width);
            }
        }
        if (Object.keys(widths).length > 0) layout.columnWidths = widths;
    }

    if (typeof value.sortClause === 'string') {
        const trimmed = value.sortClause.trim();
        if (trimmed.length > 0) layout.sortClause = trimmed;
    }

    if (Array.isArray(value.structuredFilters)) {
        const filters = value.structuredFilters
            .map(sanitizeFilter)
            .filter((f): f is StructuredFilter => f !== null)
            .slice(0, MAX_LAYOUT_FILTERS_PER_TABLE);
        if (filters.length > 0) {
            layout.structuredFilters = filters;
            if (value.filterCombinator === 'OR' || value.filterCombinator === 'AND') {
                layout.filterCombinator = value.filterCombinator;
            }
        }
    }

    if (isTableLayoutEmpty(layout)) return null;

    if (typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt)) {
        layout.updatedAt = value.updatedAt;
    }

    return layout;
}

export function isTableLayoutEmpty(layout: TableLayout | null | undefined): boolean {
    if (!layout) return true;
    const hasHidden = (layout.hiddenColumns?.length ?? 0) > 0;
    const hasWidths = layout.columnWidths ? Object.keys(layout.columnWidths).length > 0 : false;
    const hasSort = (layout.sortClause?.trim().length ?? 0) > 0;
    const hasFilters = (layout.structuredFilters?.length ?? 0) > 0;
    return !hasHidden && !hasWidths && !hasSort && !hasFilters;
}

export function sanitizeTableLayouts(value: unknown): StoredTableLayouts {
    if (!isRecord(value)) return {};
    const stored: StoredTableLayouts = {};
    for (const [connectionId, tables] of Object.entries(value)) {
        if (!isRecord(tables)) continue;
        for (const [scope, rawLayout] of Object.entries(tables)) {
            const layout = sanitizeLayout(rawLayout);
            if (!layout) continue;
            stored[connectionId] = {...stored[connectionId], [scope]: layout};
        }
    }
    return stored;
}

export function getTableLayout(
    stored: StoredTableLayouts,
    connectionId: string,
    scope: string,
): TableLayout | null {
    return stored[connectionId]?.[scope] ?? null;
}

function pruneEmptyConnections(stored: StoredTableLayouts): StoredTableLayouts {
    const result: StoredTableLayouts = {};
    for (const [connectionId, tables] of Object.entries(stored)) {
        if (Object.keys(tables).length > 0) {
            result[connectionId] = tables;
        }
    }
    return result;
}

function byteLength(value: unknown): number {
    return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function setTableLayout(
    stored: StoredTableLayouts,
    connectionId: string,
    scope: string,
    layout: TableLayout | null,
    maxBytes = MAX_TABLE_LAYOUTS_BYTES,
): StoredTableLayouts {
    const cleaned = layout ? sanitizeLayout(layout) : null;
    if (cleaned && byteLength({[connectionId]: {[scope]: cleaned}}) > maxBytes) {
        return stored;
    }
    const nextTables: Record<string, TableLayout> = {...stored[connectionId]};
    if (cleaned) {
        nextTables[scope] = cleaned;
    } else {
        delete nextTables[scope];
    }
    const next = pruneEmptyConnections({...stored, [connectionId]: nextTables});

    if (byteLength(next) <= maxBytes) return next;

    const candidates: Array<{connectionId: string; scope: string; updatedAt: number}> = [];
    for (const [cid, tables] of Object.entries(next)) {
        for (const [sc, entry] of Object.entries(tables)) {
            if (cid === connectionId && sc === scope) continue;
            candidates.push({connectionId: cid, scope: sc, updatedAt: entry.updatedAt ?? 0});
        }
    }
    candidates.sort((a, b) => a.updatedAt - b.updatedAt);

    const pruned: StoredTableLayouts = {};
    for (const [cid, tables] of Object.entries(next)) {
        pruned[cid] = {...tables};
    }

    for (const candidate of candidates) {
        if (byteLength(pruned) <= maxBytes) break;
        delete pruned[candidate.connectionId][candidate.scope];
        if (Object.keys(pruned[candidate.connectionId]).length === 0) {
            delete pruned[candidate.connectionId];
        }
    }

    return pruned;
}

export function updateTableLayout(
    stored: StoredTableLayouts,
    connectionId: string,
    scope: string,
    patch: Partial<Omit<TableLayout, 'updatedAt'>>,
    now = Date.now(),
    maxBytes = MAX_TABLE_LAYOUTS_BYTES,
): StoredTableLayouts {
    const current = getTableLayout(stored, connectionId, scope) ?? {};
    const merged: TableLayout = {
        ...current,
        ...patch,
        updatedAt: now,
    };
    return setTableLayout(stored, connectionId, scope, merged, maxBytes);
}

export function resolveLayoutHiddenColumns(
    layout: TableLayout | null | undefined,
    columns: readonly string[],
): ReadonlySet<number> {
    if (!layout?.hiddenColumns || layout.hiddenColumns.length === 0 || columns.length === 0) {
        return NO_HIDDEN_COLUMNS;
    }
    const hiddenNames = new Set(layout.hiddenColumns);
    const hidden = new Set<number>();
    columns.forEach((name, index) => {
        if (hiddenNames.has(name)) hidden.add(index);
    });
    if (hidden.size === 0 || hidden.size >= columns.length) return NO_HIDDEN_COLUMNS;
    return hidden;
}

export function hiddenIndicesToNames(
    columns: readonly string[],
    hidden: ReadonlySet<number>,
): string[] {
    const names: string[] = [];
    for (let i = 0; i < columns.length; i++) {
        if (hidden.has(i)) names.push(columns[i]);
    }
    return names;
}

export function applyLayoutColumnWidths(
    measured: LockedColumnWidths,
    columns: readonly string[],
    savedWidths: Readonly<Record<string, number>> | null | undefined,
): LockedColumnWidths {
    if (!savedWidths || Object.keys(savedWidths).length === 0) return measured;
    let applied = false;
    const widths = [...measured.widths];
    for (let i = 0; i < columns.length; i++) {
        const slot = i + 1; // Index 0 is the row-number gutter.
        if (slot >= widths.length) break;
        const saved = savedWidths[columns[i]];
        if (typeof saved === 'number' && Number.isFinite(saved)) {
            widths[slot] = clampWidth(saved);
            applied = true;
        }
    }
    if (!applied) return measured;
    return {
        ...measured,
        widths,
        resized: true,
    };
}

export function reconcileStructuredFilters(
    filters: readonly StructuredFilter[],
    validColumns: readonly string[],
): {filters: StructuredFilter[]; changed: boolean} {
    if (filters.length === 0) return {filters: [], changed: false};
    const valid = new Set(validColumns);
    let changed = false;
    const next = filters.map((filter) => {
        if (filter.column && !valid.has(filter.column) && filter.enabled !== false) {
            changed = true;
            return {...filter, enabled: false};
        }
        return filter;
    });
    return {filters: next, changed};
}

function splitOrderByTerms(sortClause: string): string[] {
    const terms: string[] = [];
    let start = 0;
    let depth = 0;
    let quote: '"' | '`' | "'" | '[' | null = null;

    for (let i = 0; i < sortClause.length; i++) {
        const ch = sortClause[i];
        if (quote) {
            const close = quote === '[' ? ']' : quote;
            if (ch === close) {
                if (sortClause[i + 1] === close) {
                    i++;
                } else {
                    quote = null;
                }
            }
            continue;
        }
        if (ch === '"' || ch === '`' || ch === "'" || ch === '[') {
            quote = ch;
        } else if (ch === '(') {
            depth++;
        } else if (ch === ')' && depth > 0) {
            depth--;
        } else if (ch === ',' && depth === 0) {
            terms.push(sortClause.slice(start, i).trim());
            start = i + 1;
        }
    }
    terms.push(sortClause.slice(start).trim());
    return terms.filter((t) => t.length > 0);
}

const ORDER_BY_SUFFIX_RE = /^(?:\s+(?:ASC|DESC))?(?:\s+NULLS\s+(?:FIRST|LAST))?$/i;

function parseSimpleOrderByColumn(term: string): {name: string; quoted: boolean} | null {
    const trimmed = term.trim();
    if (!trimmed) return null;

    let name: string | null = null;
    let quoted = false;
    let rest = '';

    if (trimmed.startsWith('"')) {
        const match = trimmed.match(/^"((?:""|[^"])+)"([\s\S]*)$/);
        if (!match) return null;
        name = match[1].replace(/""/g, '"');
        quoted = true;
        rest = match[2];
    } else if (trimmed.startsWith('`')) {
        const match = trimmed.match(/^`((?:``|[^`])+)`([\s\S]*)$/);
        if (!match) return null;
        name = match[1].replace(/``/g, '`');
        quoted = true;
        rest = match[2];
    } else if (trimmed.startsWith('[')) {
        const match = trimmed.match(/^\[((?:\]\]|[^\]])+)\]([\s\S]*)$/);
        if (!match) return null;
        name = match[1].replace(/\]\]/g, ']');
        quoted = true;
        rest = match[2];
    } else {
        const match = trimmed.match(/^([^\s,()"'`[\]+*/=<>|!-]+)([\s\S]*)$/);
        if (!match) return null;
        const token = match[1];
        if (/^\d+$/.test(token)) return null;
        const parts = token.split('.');
        name = parts[parts.length - 1] ?? null;
        rest = match[2];
    }

    if (!name || !ORDER_BY_SUFFIX_RE.test(rest)) return null;
    return {name, quoted};
}

export function sanitizeSortClauseForColumns(
    sortClause: string | undefined,
    validColumns: readonly string[],
): string {
    if (!sortClause || !sortClause.trim()) return '';
    const valid = new Set(validColumns);
    const validLower = new Set(validColumns.map((c) => c.toLowerCase()));
    const kept = splitOrderByTerms(sortClause).filter((term) => {
        const col = parseSimpleOrderByColumn(term);
        if (!col) return true;
        if (valid.has(col.name)) return true;
        return !col.quoted && validLower.has(col.name.toLowerCase());
    });
    return kept.join(', ');
}
