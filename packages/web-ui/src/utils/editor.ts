import type {Tab, SchemaCache, TableSchema} from '@/types/editor';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {quoteTableRef} from './identifiers';
import {optionsFor, scanNonCodeSpans, type DialectInput} from './sqlSplitter';
import {maskSqlComments, trimSqlPreservingTrailingLineComment} from './sqlSplitter/comments';
import {breakTrailingLineComment, resolveSqlSyntax} from './sqlSyntax';
import type {TypedCommandCaller} from '@/api/contract';
import {cleanTabForStorage, restoreTabFromStorage} from './tabCleaner';
import {filterTabsByConnection, getActiveTabForConnection} from './tabFilters';
import {getBulkClosedTabIds} from './tabPins';

export interface TabsStorage {
    tabs: Tab[];
    activeTabIds: Record<string, string>;
}

export const STORAGE_KEY = 'tabularis_editor_tabs';

export function generateTabId(): string {
    return Math.random().toString(36).substring(2, 9);
}

export async function loadEditorPreferences(
    client: TypedCommandCaller,
    connectionId: string | null,
    /** Called when the read failed or nothing has been saved for the connection. */
    onNothingRead?: () => void,
): Promise<{tabs: Tab[]; activeTabId: string | null}> {
    if (!connectionId) return {tabs: [], activeTabId: null};

    try {
        const prefs = await client.call('load_editor_preferences', {connectionId});
        if (!prefs) onNothingRead?.();
        const tabs = (prefs?.tabs || []).map(restoreTabFromStorage);
        return {tabs, activeTabId: prefs?.active_tab_id || null};
    } catch (e) {
        console.error('Failed to load editor preferences', e);
        onNothingRead?.();
        return {tabs: [], activeTabId: null};
    }
}

/** The saved form of a tab as text, ignoring the order of object keys. */
function savedForm(tab: Tab): string {
    // Restoring fills the same defaults a tab read from storage has.
    return JSON.stringify(
        restoreTabFromStorage(cleanTabForStorage(tab) as Partial<Tab>),
        (_key, value) =>
            value && typeof value === 'object' && !Array.isArray(value)
                ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
                : value,
    );
}

/**
 * Combines the tabs held in memory with the stored ones, given what this window
 * saved last. If storage still has exactly that, nobody else wrote it and the
 * held tabs stand, unsaved changes included. Otherwise storage decides which
 * tabs exist, and a held tab (with its results and pending edits) stays only
 * where the stored one did not change.
 */
export function mergeStoredTabs(held: Tab[], stored: Tab[], lastSaved: Tab[]): Tab[] {
    // Leaving the last open connection clears the tabs held here.
    if (held.length === 0) return stored;

    const storedForms = stored.map(savedForm);
    const savedForms = lastSaved.map(savedForm);
    // The form holds the id, so this also compares membership and order.
    if (JSON.stringify(storedForms) === JSON.stringify(savedForms)) return held;

    const heldById = new Map(held.map((tab) => [tab.id, tab]));
    const savedById = new Map(lastSaved.map((tab, i) => [tab.id, savedForms[i]]));
    return stored.map((tab, i) => {
        const live = heldById.get(tab.id);
        if (!live) return tab;
        const unchanged =
            storedForms[i] === savedById.get(tab.id) || storedForms[i] === savedForm(live);
        return unchanged ? live : tab;
    });
}

/** @deprecated Use loadEditorPreferences instead */
export async function loadTabsFromStorage(
    client: TypedCommandCaller,
    connectionId: string | null,
): Promise<Tab[]> {
    return (await loadEditorPreferences(client, connectionId)).tabs;
}

/** @deprecated Use loadEditorPreferences instead */
export async function loadActiveTabId(
    client: TypedCommandCaller,
    connectionId: string | null,
): Promise<string | null> {
    return (await loadEditorPreferences(client, connectionId)).activeTabId;
}

/** Saves the tabs of a connection. Returns whether they were saved. */
export async function saveTabsToStorage(
    client: TypedCommandCaller,
    connectionId: string,
    tabs: Tab[],
    activeTabId: string | null,
): Promise<boolean> {
    try {
        // Clean tabs before saving: remove temporary data like results, errors, etc.
        const cleanedTabs = tabs.map(cleanTabForStorage);

        await client.call('save_editor_preferences', {
            connectionId,
            preferences: {
                tabs: cleanedTabs,
                active_tab_id: activeTabId,
            },
        });
        return true;
    } catch (e) {
        console.error('Failed to save tabs to storage', e);
        return false;
    }
}

export function createInitialTabState(connectionId: string | null, partial?: Partial<Tab>): Tab {
    return {
        id: generateTabId(),
        title: 'Console',
        type: 'console',
        query: '',
        result: null,
        error: '',
        executionTime: null,
        page: 1,
        activeTable: null,
        pkColumns: null,
        isLoading: false,
        connectionId: connectionId || '',
        isEditorOpen: partial?.isEditorOpen ?? partial?.type !== 'table',
        ...partial,
    };
}

export function generateTabTitle(
    tabs: Tab[],
    activeConnectionId: string,
    partial?: Partial<Tab>,
): string {
    if (partial?.title) {
        return partial.title;
    }

    if (partial?.type === 'table' && partial.activeTable) {
        return partial.activeTable;
    }

    const consoleCount = tabs.filter(
        (t) => t.connectionId === activeConnectionId && t.type === 'console',
    ).length;
    const queryBuilderCount = tabs.filter(
        (t) => t.connectionId === activeConnectionId && t.type === 'query_builder',
    ).length;

    if (partial?.type === 'query_builder') {
        return queryBuilderCount === 0 ? 'Visual Query' : `Visual Query ${queryBuilderCount + 1}`;
    }

    if (partial?.type === 'notebook') {
        const notebookCount = tabs.filter(
            (t) => t.connectionId === activeConnectionId && t.type === 'notebook',
        ).length;
        return notebookCount === 0 ? 'Notebook' : `Notebook ${notebookCount + 1}`;
    }

    return consoleCount === 0 ? 'Console' : `Console ${consoleCount + 1}`;
}

export function getTabDisplayTitle(tab: Tab, tabs: Tab[]): string {
    if (tab.type !== 'table' || !tab.schema || tab.title !== tab.activeTable) {
        return tab.title;
    }
    const sameTableOtherSchema = tabs.some(
        (t) =>
            t.id !== tab.id &&
            t.connectionId === tab.connectionId &&
            t.type === 'table' &&
            t.title === t.activeTable &&
            t.activeTable === tab.activeTable &&
            t.schema !== tab.schema,
    );
    return sameTableOtherSchema ? `${tab.schema}.${tab.title}` : tab.title;
}

/**
 * Untruncated tab name for the tab strip's tooltip and accessible name, so
 * tabs whose titles share a long prefix can still be told apart. Table tabs
 * are qualified with their database and schema; a console shows the database
 * it runs against when one is given (multi-database layouts).
 */
export function getTabFullTitle(tab: Tab, tabs: Tab[], consoleDatabase?: string): string {
    if (tab.type === 'table' && tab.activeTable && tab.title === tab.activeTable) {
        return [tab.database, tab.schema, tab.activeTable].filter(Boolean).join('.');
    }
    const title = getTabDisplayTitle(tab, tabs);
    return tab.type === 'console' && consoleDatabase ? `${title} (${consoleDatabase})` : title;
}

export function findExistingTableTab(
    tabs: Tab[],
    connectionId: string,
    tableName: string | undefined,
    schema?: string,
    database?: string,
): Tab | undefined {
    if (!tableName) return undefined;
    return tabs.find(
        (t) =>
            t.connectionId === connectionId &&
            t.type === 'table' &&
            t.activeTable === tableName &&
            (t.schema || undefined) === (schema || undefined) &&
            (t.database || undefined) === (database || undefined),
    );
}

/** Literal suffix so a duplicated tab stays recognizable in every locale. */
export const DUPLICATE_TAB_TITLE_SUFFIX = ' (copy)';

/** Console and table tabs can be duplicated. Notebooks cannot. */
export function canDuplicateTab(type: Tab['type'] | undefined): boolean {
    return type === 'console' || type === 'table';
}

/**
 * Notebooks and consoles that are not linked to a `.sql` file can be renamed.
 * File-backed consoles keep the file name, and other tab types cannot.
 */
export function canRenameTab(
    tab: Pick<Tab, 'type' | 'sourceFilePath'> | null | undefined,
): boolean {
    if (!tab) return false;
    if (tab.type === 'notebook') return true;
    return tab.type === 'console' && !tab.sourceFilePath;
}

/**
 * Fields copied into a new tab: SQL, parameters, table, schema/database,
 * and editability flags (`readOnly`, `materialized`).
 * Results, the source `.sql` path, notebook ids and the pinned state are left behind.
 */
export function buildDuplicatedTab(source: Tab): Partial<Tab> | null {
    if (!canDuplicateTab(source.type)) return null;

    const duplicate: Partial<Tab> = {
        type: source.type,
        title: `${source.title}${DUPLICATE_TAB_TITLE_SUFFIX}`,
        query: source.query,
        activeTable: source.activeTable,
    };

    if (source.queryParams) {
        duplicate.queryParams = {...source.queryParams};
    }

    if (source.schema !== undefined) {
        duplicate.schema = source.schema;
    }

    if (source.materialized) {
        duplicate.materialized = true;
    }

    if (source.readOnly) {
        duplicate.readOnly = true;
    }

    return duplicate;
}

/**
 * Insert `tab` immediately after `afterTabId`, preserving every other tab's
 * relative order (including tabs from other connections). Appends when the
 * id is missing. Does not mutate `tabs`.
 */
export function insertTabAfter(tabs: Tab[], afterTabId: string, tab: Tab): Tab[] {
    const index = tabs.findIndex((candidate) => candidate.id === afterTabId);
    if (index === -1) return [...tabs, tab];
    const next = tabs.slice();
    next.splice(index + 1, 0, tab);
    return next;
}

export function getConnectionTabs(tabs: Tab[], connectionId: string | null): Tab[] {
    return filterTabsByConnection(tabs, connectionId);
}

export function getActiveTab(
    tabs: Tab[],
    connectionId: string | null,
    activeTabId: string | null,
): Tab | null {
    return getActiveTabForConnection(tabs, connectionId, activeTabId);
}

export interface CloseTabResult {
    newTabs: Tab[];
    newActiveTabId: string | null;
}

export function closeTabWithState(
    tabs: Tab[],
    connectionId: string,
    activeTabId: string | null,
    tabIdToClose: string,
): CloseTabResult {
    const newTabs = tabs.filter((t) => t.id !== tabIdToClose);
    const connTabs = newTabs.filter((t) => t.connectionId === connectionId);

    // If closing the active tab, find next active tab (prefer previous tab)
    let newActiveTabIdResult = activeTabId;
    if (activeTabId === tabIdToClose) {
        const originalConnTabs = tabs.filter((t) => t.connectionId === connectionId);
        const closedIdx = originalConnTabs.findIndex((t) => t.id === tabIdToClose);
        const nextActiveIdx = Math.max(0, closedIdx - 1);
        const nextActiveTab = connTabs[nextActiveIdx];
        newActiveTabIdResult = nextActiveTab?.id || null;
    }

    return {
        newTabs,
        newActiveTabId: newActiveTabIdResult,
    };
}

/**
 * Closes every unpinned tab of a connection. Pinned tabs stay open: the active tab
 * stays active when it is one of them, otherwise the last pinned tab becomes active.
 * `closedIds`, when given, are the tabs to close, as checked before closing them.
 */
export function closeAllTabsForConnection(
    tabs: Tab[],
    connectionId: string,
    activeTabId: string | null = null,
    closedIds: readonly string[] = getBulkClosedTabIds(
        tabs.filter((t) => t.connectionId === connectionId),
        'all',
    ),
): {newTabs: Tab[]; newActiveTabId: string | null} {
    const newTabs = tabs.filter(
        (t) => t.connectionId !== connectionId || !closedIds.includes(t.id),
    );
    const keptTabs = newTabs.filter((t) => t.connectionId === connectionId);
    return {
        newTabs,
        newActiveTabId: keptTabs.some((t) => t.id === activeTabId)
            ? activeTabId
            : (keptTabs.at(-1)?.id ?? null),
    };
}

/**
 * Closes every other unpinned tab of a connection, keeping `keepTabId` and pinned tabs.
 * `closedIds`, when given, are the tabs to close, as checked before closing them.
 */
export function closeOtherTabsForConnection(
    tabs: Tab[],
    connectionId: string,
    keepTabId: string,
    closedIds: readonly string[] = getBulkClosedTabIds(
        tabs.filter((t) => t.connectionId === connectionId),
        'others',
        keepTabId,
    ),
): Tab[] {
    return tabs.filter((t) => t.connectionId !== connectionId || !closedIds.includes(t.id));
}

export function closeTabsToLeft(
    tabs: Tab[],
    connectionId: string,
    targetTabId: string,
    activeTabId: string | null,
    closedIds?: readonly string[],
): {newTabs: Tab[]; newActiveTabId: string | null} {
    const connTabs = tabs.filter((t) => t.connectionId === connectionId);
    const targetIndex = connTabs.findIndex((t) => t.id === targetTabId);

    if (targetIndex === -1) {
        return {newTabs: tabs, newActiveTabId: activeTabId};
    }

    // Pinned tabs to the left stay open.
    const tabsToClose = closedIds ?? getBulkClosedTabIds(connTabs, 'left', targetTabId);
    const otherConnTabs = tabs.filter((t) => t.connectionId !== connectionId);
    const remainingConnTabs = connTabs.filter((t) => !tabsToClose.includes(t.id));

    const activeTabWasClosed = activeTabId ? tabsToClose.includes(activeTabId) : false;
    const newActiveTabId = activeTabWasClosed ? targetTabId : activeTabId;

    return {
        newTabs: [...otherConnTabs, ...remainingConnTabs],
        newActiveTabId,
    };
}

export function closeTabsToRight(
    tabs: Tab[],
    connectionId: string,
    targetTabId: string,
    activeTabId: string | null,
    closedIds?: readonly string[],
): {newTabs: Tab[]; newActiveTabId: string | null} {
    const connTabs = tabs.filter((t) => t.connectionId === connectionId);
    const targetIndex = connTabs.findIndex((t) => t.id === targetTabId);

    if (targetIndex === -1) {
        return {newTabs: tabs, newActiveTabId: activeTabId};
    }

    // Pinned tabs to the right stay open.
    const tabsToClose = closedIds ?? getBulkClosedTabIds(connTabs, 'right', targetTabId);
    const otherConnTabs = tabs.filter((t) => t.connectionId !== connectionId);
    const remainingConnTabs = connTabs.filter((t) => !tabsToClose.includes(t.id));

    const activeTabWasClosed = activeTabId ? tabsToClose.includes(activeTabId) : false;
    const newActiveTabId = activeTabWasClosed ? targetTabId : activeTabId;

    return {
        newTabs: [...otherConnTabs, ...remainingConnTabs],
        newActiveTabId,
    };
}

export function updateTabInList(
    tabs: Tab[],
    tabId: string,
    partial: Partial<Tab> | ((tab: Tab) => Partial<Tab>),
): Tab[] {
    return tabs.map((t) =>
        t.id === tabId ? {...t, ...(typeof partial === 'function' ? partial(t) : partial)} : t,
    );
}

// Schema cache utilities
export function shouldUseCachedSchema(
    cached: SchemaCache | undefined,
    schemaVersion?: number,
): boolean {
    if (!cached) return false;

    // If schemaVersion is provided, check if it matches
    if (schemaVersion !== undefined && cached.version !== schemaVersion) {
        return false;
    }

    // Check if cache is less than 5 minutes old (300000 ms)
    const isFresh = Date.now() - cached.timestamp < 300000;
    return isFresh;
}

/**
 * Drops every cached snapshot of one connection. Keys are the connection id,
 * then the database and schema when there are any, joined with `:`.
 */
export function dropSchemaCacheForConnection(
    cache: Record<string, SchemaCache>,
    connectionId: string,
): Record<string, SchemaCache> {
    return Object.fromEntries(
        Object.entries(cache).filter(
            ([key]) => key !== connectionId && !key.startsWith(`${connectionId}:`),
        ),
    );
}

export function createSchemaCacheEntry(data: TableSchema[], version: number): SchemaCache {
    return {
        data,
        version,
        timestamp: Date.now(),
    };
}

export interface ReconstructQueryOptions {
    filterOverride?: string | null;
    sortOverride?: string | null;
    limitOverride?: number | null;
    wrapLimitSubquery?: boolean;
}

/**
 * Fold macOS "Smart Quotes" (curly ‘ ’ “ ”) back to straight ASCII quotes.
 * SQL engines only accept straight ' as a string delimiter, so a filter typed
 * as `status = 'x'` that the OS rewrote to `status = ‘x’` fails to parse
 * ("unterminated quoted string").
 */
export function normalizeSmartQuotes(s: string): string {
    return s.replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"');
}

/**
 * Reconstruct a SELECT query for a table tab with filters, sort, and limit.
 * Optional overrides replace the tab's own clause values when provided.
 * When wrapLimitSubquery is true, the LIMIT is applied via a subquery wrapper
 * instead of appending directly.
 */
export function reconstructTableQuery(
    tab: Tab,
    driver?: string | PluginManifest | DriverCapabilities,
    options?: ReconstructQueryOptions,
): string {
    if (!tab.activeTable) {
        return tab.query;
    }

    const filterClause =
        options?.filterOverride !== undefined ? options.filterOverride : tab.filterClause;
    const sortClause = options?.sortOverride !== undefined ? options.sortOverride : tab.sortClause;
    const limitClause =
        options?.limitOverride !== undefined ? options.limitOverride : tab.limitClause;

    const filter = filterClause
        ? `WHERE ${breakTrailingLineComment(normalizeSmartQuotes(filterClause), driver)}`
        : '';
    const sort = sortClause ? `ORDER BY ${normalizeSmartQuotes(sortClause)}` : '';
    const quotedTable = quoteTableRef(tab.activeTable, driver, tab.schema);
    const dialect = typeof driver === 'string' ? driver : resolveSqlSyntax(driver);
    const dialectOptions = optionsFor(dialect);

    let baseQuery = trimSqlPreservingTrailingLineComment(
        `SELECT * FROM ${quotedTable} ${filter} ${sort}`,
        dialectOptions,
    );

    if (limitClause && limitClause > 0) {
        if (options?.wrapLimitSubquery) {
            baseQuery = `SELECT * FROM (${baseQuery} LIMIT ${limitClause}) AS limited_subset`;
        } else {
            baseQuery = `${baseQuery} LIMIT ${limitClause}`;
        }
    }

    return collapseWhitespaceOutsideLiterals(baseQuery, dialect);
}

/**
 * Collapses runs of whitespace to one space, except inside string literals and
 * comments, so a filter on `'John  Smith'` still matches that value. Without a
 * known dialect there are no literal spans to keep (see `scanNonCodeSpans`) and
 * every run is collapsed.
 */
function collapseWhitespaceOutsideLiterals(sql: string, dialect: DialectInput): string {
    const commentMask = maskSqlComments(sql, optionsFor(dialect));
    const lineCommentStarts = new Set(commentMask.lineCommentSpans.map(({start}) => start));
    const spansByStart = new Map<number, {start: number; end: number}>();
    for (const span of scanNonCodeSpans(sql, dialect)) {
        const startsLineComment = sql.startsWith('--', span.start) || sql[span.start] === '#';
        if (!startsLineComment || lineCommentStarts.has(span.start)) {
            spansByStart.set(span.start, span);
        }
    }
    for (const span of commentMask.lineCommentSpans) {
        spansByStart.set(span.start, span);
    }
    let out = '';
    let cursor = 0;
    const spans = [...spansByStart.values()].sort((left, right) => left.start - right.start);
    for (const {start, end} of spans) {
        out += sql.slice(cursor, start).replace(/\s+/g, ' ') + sql.slice(start, end);
        cursor = end;
        if (lineCommentStarts.has(start)) {
            const lineEnding = sql.startsWith('\r\n', cursor)
                ? '\r\n'
                : sql[cursor] === '\n' || sql[cursor] === '\r'
                  ? sql[cursor]
                  : null;
            if (lineEnding) {
                out += lineEnding;
                cursor += lineEnding.length;
            }
        }
    }
    return trimSqlPreservingTrailingLineComment(
        out + sql.slice(cursor).replace(/\s+/g, ' '),
        optionsFor(dialect),
    );
}

/**
 * Format an export filename with timestamp and extension
 * @param tableName - Name of the table being exported
 * @param format - Export format (csv, json, etc.)
 * @returns Formatted filename
 */
export function formatExportFileName(tableName: string, format: string): string {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const safeName = tableName.replace(/[^a-zA-Z0-9_-]/g, '_');
    return `${safeName}_${timestamp}.${format}`;
}

/**
 * Validate a page number input
 * @param pageInput - Page number as string
 * @param totalPages - Total number of pages available
 * @returns True if page number is valid
 */
export function validatePageNumber(pageInput: string, totalPages: number): boolean {
    const num = parseInt(pageInput, 10);
    return !isNaN(num) && num >= 1 && num <= totalPages;
}

/**
 * Calculate total pages based on total rows and page size
 * @param totalRows - Total number of rows
 * @param pageSize - Number of rows per page
 * @returns Total number of pages
 */
export function calculateTotalPages(totalRows: number | null, pageSize: number): number {
    if (totalRows === null || totalRows === 0) return 1;
    return Math.ceil(totalRows / pageSize);
}

/**
 * Resolve the page size to request from the backend for a tab.
 * The per-tab override wins over the global setting; a value of 0 means
 * "no pagination" and yields undefined so no limit is sent at all.
 * @param tabPageSize - Per-tab override (Tab.pageSize), if any
 * @param globalPageSize - The resultPageSize from the global settings
 * @returns The page size to send, or undefined to disable pagination
 */
export function resolveTabPageSize(
    tabPageSize: number | undefined,
    globalPageSize: number | undefined,
): number | undefined {
    if (tabPageSize === 0) return undefined;
    if (tabPageSize && tabPageSize > 0) return tabPageSize;
    return globalPageSize && globalPageSize > 0 ? globalPageSize : 100;
}

export interface SqlListOptions {
    /** Character wrapped around each non-numeric value. Defaults to `'`. */
    quote?: string;
    /** Text placed between values. Defaults to `", "`. */
    separator?: string;
    /** Drop repeated values, keeping the first occurrence. Defaults to false. */
    dedupe?: boolean;
}

// Plain decimal numbers only: a leading zero ("007") or a leading "+" usually
// marks an identifier or phone number that has to stay a quoted string.
const SQL_LIST_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

/**
 * Turns pasted values (one per line, or separated by tabs or commas) into a
 * list ready for `IN (...)`. Values are trimmed and blanks skipped. When every
 * value is a number the list is left unquoted; otherwise every value is quoted
 * and embedded quotes are escaped by doubling them (`O'Brien` → `'O''Brien'`).
 *
 * @param text - Raw text, e.g. a column copied from a spreadsheet
 * @param options - Quote character, separator, and whether to drop duplicates
 * @returns The formatted list, or an empty string when there are no values
 */
export function toSqlList(text: string, options: SqlListOptions = {}): string {
    const {quote = "'", separator = ', ', dedupe = false} = options;
    let values = text
        .split(/[\r\n\t,]+/)
        .map((value) => value.trim())
        .filter((value) => value !== '');
    if (dedupe) values = [...new Set(values)];
    if (values.length > 0 && values.every((value) => SQL_LIST_NUMBER.test(value))) {
        return values.join(separator);
    }
    return values
        .map((value) => `${quote}${value.split(quote).join(quote + quote)}${quote}`)
        .join(separator);
}
