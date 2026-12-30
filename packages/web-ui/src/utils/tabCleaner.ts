import type {Tab} from '@/types/editor';
import {normalizeAutoRefreshInterval} from './autoRefresh';
import {normalizeCompareConfig} from './dataCompare';

/**
 * Interface representing a cleaned tab with only persistent data
 */
export interface CleanedTab {
    id: string;
    title: string;
    type: Tab['type'];
    query: string;
    page: number;
    activeTable: string | null;
    pkColumns: string[] | null;
    connectionId: string;
    database?: string;
    flowState?: Tab['flowState'];
    isEditorOpen?: boolean;
    filterClause?: string;
    sortClause?: string;
    limitClause?: number;
    pageSize?: number;
    transposed?: boolean;
    autoRefreshIntervalMs?: Tab['autoRefreshIntervalMs'];
    queryParams?: Record<string, string>;
    pluginId?: string;
    workspaceId?: string;
    notebookId?: string;
    schema?: string;
    readOnly?: boolean;
    sourceFilePath?: string;
    sourceFileContent?: string;
    sourceFileDirty?: boolean;
    sourceFileLink?: Tab['sourceFileLink'];
    pinned?: boolean;
    transactionMode?: Tab['transactionMode'];
    compareConfig?: Tab['compareConfig'];
}

/**
 * Removes temporary/runtime data from a tab, keeping only persistent state.
 * Excludes: result, error, executionTime, isLoading, pendingChanges, pendingDeletions, selectedRows
 * For notebook tabs: only persists notebookId reference, not the full notebookState.
 *
 * @param tab - The tab to clean
 * @returns A cleaned tab with only persistent data
 */
export function cleanTabForStorage(tab: Tab): CleanedTab {
    if (tab.type === 'plugin-workspace') {
        return {
            id: tab.id,
            title: tab.title,
            type: tab.type,
            connectionId: tab.connectionId,
            pluginId: tab.pluginId,
            workspaceId: tab.workspaceId,
            query: '',
            page: 1,
            activeTable: null,
            pkColumns: null,
        };
    }
    return {
        id: tab.id,
        title: tab.title,
        type: tab.type,
        query: tab.query,
        page: tab.page,
        activeTable: tab.activeTable,
        pkColumns: tab.pkColumns,
        connectionId: tab.connectionId,
        database: tab.database,
        flowState: tab.flowState,
        isEditorOpen: tab.isEditorOpen,
        filterClause: tab.filterClause,
        sortClause: tab.sortClause,
        limitClause: tab.limitClause,
        pageSize: tab.pageSize,
        transposed: tab.transposed,
        autoRefreshIntervalMs: normalizeAutoRefreshInterval(tab.autoRefreshIntervalMs),
        queryParams: tab.queryParams,
        notebookId: tab.notebookId,
        schema: tab.schema,
        readOnly: tab.readOnly,
        sourceFilePath: tab.sourceFilePath,
        sourceFileContent: tab.sourceFileContent,
        sourceFileDirty: tab.sourceFileDirty,
        sourceFileLink: tab.sourceFileLink,
        pinned: tab.pinned,
        transactionMode: tab.transactionMode,
        ...(tab.compareConfig ? {compareConfig: tab.compareConfig} : {}),
    };
}

/**
 * Restores a tab from storage, adding default values for temporary fields
 *
 * @param cleanedTab - The cleaned tab from storage
 * @returns A full tab with default values for temporary fields
 */
export function restoreTabFromStorage(cleanedTab: Partial<Tab>): Tab {
    // Workspace persistence is an allowlist: never revive arbitrary plugin runtime state.
    if (cleanedTab.type === 'plugin-workspace') {
        cleanedTab = cleanTabForStorage(cleanedTab as Tab);
    }
    return {
        ...cleanedTab,
        id: cleanedTab.id || '',
        title: cleanedTab.title || 'Untitled',
        type: cleanedTab.type || 'console',
        query: cleanedTab.query || '',
        page: cleanedTab.page || 1,
        activeTable: cleanedTab.activeTable || null,
        pkColumns: cleanedTab.pkColumns || null,
        connectionId: cleanedTab.connectionId || '',
        result: null,
        error: '',
        executionTime: null,
        isLoading: false,
        autoRefreshIntervalMs: normalizeAutoRefreshInterval(cleanedTab.autoRefreshIntervalMs),
        isAutoRefreshing: false,
        autoRefreshError: '',
        pendingChanges: undefined,
        pendingInsertions: undefined,
        pendingDeletions: undefined,
        selectedRows: undefined,
        notebookId: cleanedTab.notebookId,
        notebookState: undefined,
        ...(cleanedTab.type === 'compare'
            ? {compareConfig: normalizeCompareConfig(cleanedTab.compareConfig)}
            : {}),
    };
}
