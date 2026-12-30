import {
    useState,
    useEffect,
    useLayoutEffect,
    useMemo,
    useCallback,
    useRef,
    useSyncExternalStore,
} from 'react';
import type {ReactNode} from 'react';
import type {Tab, SchemaCache, TableSchema, QueryResultEntry} from '@/types/editor';
import {EditorContext, type AddTabOptions} from './EditorContext';
import {useDatabase} from '@/hooks/useDatabase';
import {useTabularisClient} from '@/hooks/useTabularisClient';
import {forgetResultChartStates} from '@/hooks/useResultChartState';
import {forgetHiddenColumns} from '@/hooks/useHiddenColumns';
import {forgetColumnOrders} from '@/hooks/useColumnOrder';
import {forgetPinnedResults, forgetPinnedResultsOutside} from '@/hooks/usePinnedResult';
import {forgetSqlBookmarks} from '@/utils/sqlEditorBookmarks';
import {forgetDateTimeColumns} from '@/hooks/useDateTimeColumns';
import {
    generateTabId,
    loadEditorPreferences,
    saveTabsToStorage,
    createInitialTabState,
    generateTabTitle,
    findExistingTableTab,
    insertTabAfter,
    getConnectionTabs,
    getActiveTab,
    closeTabWithState,
    closeAllTabsForConnection,
    closeOtherTabsForConnection,
    closeTabsToLeft,
    closeTabsToRight,
    updateTabInList,
    shouldUseCachedSchema,
    createSchemaCacheEntry,
    dropSchemaCacheForConnection,
    mergeStoredTabs,
} from '@/utils/editor';
import {moveTab} from '@/utils/tabDnd';
import {
    getBulkClosedTabIds,
    keepPinnedTabsFirst,
    setTabPinned,
    type BulkTabCloseAction,
} from '@/utils/tabPins';
import {getRecentTabIds as orderRecentTabs} from '@/utils/tabScroll';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import {
    pushClosedTabs,
    popClosedTab,
    insertReopenedTab,
    type ClosedTabsByConnection,
} from '@/utils/closedTabs';
import {getTabRequest, subscribeTabRequests, takeTabRequest} from '@/utils/tabRequests';
import {forgetCompareSessions} from '@/utils/dataCompareStore';
import {createNotebookFromState, evictFromCache, flushAllPendingSaves} from '@/utils/notebookStore';
import {flushPendingEditorChanges} from '@/utils/pendingEditorChanges';
import {useTransactionGuard} from '@/hooks/useTransactionGuard';

export const EditorProvider = ({children}: {children: ReactNode}) => {
    const client = useTabularisClient();
    const {activeConnectionId, openConnectionIds} = useDatabase();
    const {guardTabs} = useTransactionGuard();
    const [tabs, setTabs] = useState<Tab[]>([]);
    const [activeTabIds, setActiveTabIds] = useState<Record<string, string>>({});
    const [isLoading, setIsLoading] = useState(true);
    const loadedConnectionIdRef = useRef<string | null>(null);
    const [loadedConnectionId, setLoadedConnectionId] = useState<string | null>(null);
    const recentTabs = useRef<Record<string, string[]>>({});
    const previewTabs = useRef<Record<string, string | null>>({});
    const historySnapshot = useRef<{
        tabKey: string;
        activeIds: Record<string, string>;
        connectionId: string | null;
    } | null>(null);

    // History is runtime-only and belongs to the connection, not an editor pane.
    useEffect(() => {
        const tabKey = JSON.stringify(tabs.map((tab) => [tab.connectionId, tab.id]));
        const previous = historySnapshot.current;
        const tabsChanged = previous?.tabKey !== tabKey;
        if (
            !tabsChanged &&
            previous?.activeIds === activeTabIds &&
            previous.connectionId === activeConnectionId
        )
            return;
        historySnapshot.current = {
            tabKey,
            activeIds: activeTabIds,
            connectionId: activeConnectionId,
        };
        // Result updates do not affect history. Prune all connections only when
        // the open tabs change, including tabs removed from an inactive connection.
        if (tabsChanged) {
            for (const connectionId of Object.keys(recentTabs.current)) {
                if (connectionId === activeConnectionId) continue;
                const open = tabs.filter((tab) => tab.connectionId === connectionId);
                recentTabs.current[connectionId] = orderRecentTabs(
                    open,
                    recentTabs.current[connectionId],
                );
            }
        }
        if (!activeConnectionId) return;
        const open = tabs.filter((tab) => tab.connectionId === activeConnectionId);
        const activeId = activeTabIds[activeConnectionId];
        const history = recentTabs.current[activeConnectionId] ?? [];
        const committed =
            activeId && previewTabs.current[activeConnectionId] !== activeId
                ? [activeId, ...history]
                : history;
        recentTabs.current[activeConnectionId] = orderRecentTabs(open, committed);
    }, [tabs, activeTabIds, activeConnectionId]);

    // Closed tabs per connection, for "reopen closed tab". The state mirrors
    // closedTabsRef (kept in sync immediately) so consumers re-render on
    // canReopenClosedTab while reads stay synchronous across quick presses.
    const [closedTabs, setClosedTabs] = useState<ClosedTabsByConnection>({});
    const closedTabsRef = useRef<ClosedTabsByConnection>({});

    const schemaCacheRef = useRef<Record<string, SchemaCache>>({});
    // Counts the schema changes seen per connection. A snapshot read that began
    // before one finishes with old data, and must not be cached over the drop.
    const schemaGenerationRef = useRef<Record<string, number>>({});
    // The diagram reads this cache for up to five minutes. DDL from a console
    // outdates it at once (#1787). If the subscription cannot be made, the cache
    // simply keeps its five-minute expiry.
    useEffect(() => {
        const unlisten = client
            .subscribe('schema-changed', ({connectionId}) => {
                schemaGenerationRef.current[connectionId] =
                    (schemaGenerationRef.current[connectionId] ?? 0) + 1;
                schemaCacheRef.current = dropSchemaCacheForConnection(
                    schemaCacheRef.current,
                    connectionId,
                );
            })
            .catch(() => undefined);
        return () => {
            void unlisten.then((stop) => stop?.());
        };
    }, [client]);
    const tabsRef = useRef<Tab[]>([]);
    const refreshSchedules = useRef(new Map<string, AutoRefreshSchedule>());
    const getAutoRefreshSchedule = useCallback((tabId: string) => {
        let schedule = refreshSchedules.current.get(tabId);
        if (!schedule) {
            schedule = createAutoRefreshSchedule();
            refreshSchedules.current.set(tabId, schedule);
        }
        return schedule;
    }, []);

    useEffect(() => {
        const open = new Set(tabs.map((tab) => tab.id));
        for (const [id, schedule] of refreshSchedules.current) {
            if (!open.has(id)) {
                schedule.invalidate();
                refreshSchedules.current.delete(id);
            }
        }
    }, [tabs]);
    // A notebook the user asked to open from a different connection. Resolved
    // once that connection's tabs have finished loading (see effect below), so
    // the freshly-added tab isn't wiped by the in-flight preference load.
    const pendingNotebookRef = useRef<{
        connectionId: string;
        notebookId: string;
        title: string;
    } | null>(null);

    useEffect(() => {
        tabsRef.current = tabs;
    }, [tabs]);

    // Every tab close ends here, so a tab leaving the list releases its pinned
    // connection, rolling back any transaction it left open, and drops its result
    // chart views, hidden columns and SQL bookmarks. The list cleared with no active connection
    // is skipped: disconnect and a failed health check release in the backend,
    // and a detached window reopens the same tabs and continues them. Column
    // orders, pinned results, bookmarks and comparisons go with the tabs in that
    // case too: they belong to this window, which the saved tabs do not keep, and
    // nothing else would drop them.
    const releasedFromTabsRef = useRef<Tab[]>([]);
    useEffect(() => {
        const previous = releasedFromTabsRef.current;
        releasedFromTabsRef.current = tabs;
        const open = new Set(tabs.map((t) => t.id));
        const closed = previous.filter((tab) => !open.has(tab.id));
        forgetColumnOrders(closed.map((tab) => tab.id));
        forgetPinnedResults(closed.map((tab) => tab.id));
        forgetSqlBookmarks(closed.map((tab) => tab.id));
        forgetCompareSessions(
            client,
            closed.map((tab) => tab.id),
        );
        if (!activeConnectionId) return;
        forgetResultChartStates(closed.map((tab) => tab.id));
        forgetHiddenColumns(closed.map((tab) => tab.id));
        forgetDateTimeColumns(closed.map((tab) => tab.id));
        forgetDateTimeColumns(closed.map((tab) => tab.id));
        for (const tab of closed) {
            void client
                .call('release_query_session', {
                    connectionId: tab.connectionId,
                    sessionId: tab.id,
                })
                .catch(() => {
                    // The tab is already gone; nothing useful to surface.
                });
        }
    }, [tabs, activeConnectionId, client]);

    // A disconnected connection keeps its tabs while another one is active, but
    // not the results pinned on them.
    useEffect(() => {
        forgetPinnedResultsOutside(openConnectionIds);
    }, [openConnectionIds]);

    // Once a connection leaves this window (disconnected, or moved to its own
    // window), another window may change its saved tabs. The copies held here
    // must then be checked against storage before they are shown or saved again.
    const previousOpenIdsRef = useRef(new Set<string>());
    const staleTabsRef = useRef(new Set<string>());
    const lastSavedTabsRef = useRef(new Map<string, Tab[]>());
    const runningSavesRef = useRef(new Map<string, Promise<void>>());
    useEffect(() => {
        const open = new Set(openConnectionIds);
        for (const id of previousOpenIdsRef.current) {
            if (!open.has(id)) staleTabsRef.current.add(id);
        }
        previousOpenIdsRef.current = open;
    }, [openConnectionIds]);

    // Load tabs from file storage when connection changes
    useEffect(() => {
        let cancelled = false;
        // Invalidate synchronously before the persistence effect sees this connection.
        loadedConnectionIdRef.current = null;
        setLoadedConnectionId(null);
        if (!activeConnectionId) {
            setTabs([]);
            setIsLoading(false);
            return;
        }

        // This connection's tabs are already live in memory. Storage copies are
        // saved result-stripped, so reloading them here would wipe the query
        // results of every tab whenever the user switches connections (#292).
        const hasLiveTabs = tabsRef.current.some((t) => t.connectionId === activeConnectionId);
        if (hasLiveTabs && !staleTabsRef.current.has(activeConnectionId)) {
            loadedConnectionIdRef.current = activeConnectionId;
            setLoadedConnectionId(activeConnectionId);
            setIsLoading(false);
            return;
        }

        const loadPreferences = async () => {
            setIsLoading(true);
            try {
                // What is read has to be compared with the last save, so let it finish.
                const runningSave = runningSavesRef.current.get(activeConnectionId);
                if (runningSave) await runningSave;
                if (cancelled) return;
                let nothingRead = false;
                const {tabs: loadedTabs, activeTabId: loadedActiveTabId} =
                    await loadEditorPreferences(client, activeConnectionId, () => {
                        nothingRead = true;
                    });
                if (cancelled) return;
                // The read failed or found nothing: the tabs held here are all there is.
                if (nothingRead && hasLiveTabs) return;

                // Migrate old notebook tabs: notebookState → notebookId
                for (const tab of loadedTabs) {
                    if (tab.type === 'notebook' && tab.notebookState && !tab.notebookId) {
                        try {
                            const {notebookId} = await createNotebookFromState(
                                tab.title,
                                tab.notebookState,
                                activeConnectionId,
                                client,
                            );
                            tab.notebookId = notebookId;
                            tab.notebookState = undefined;
                        } catch (e) {
                            console.error('Failed to migrate notebook tab:', e);
                        }
                    }
                }

                if (cancelled) return;
                // Merge loaded tabs with tabs from other connections
                const lastSaved = lastSavedTabsRef.current.get(activeConnectionId) ?? [];
                const merge = (all: Tab[]) =>
                    mergeStoredTabs(
                        all.filter((t) => t.connectionId === activeConnectionId),
                        loadedTabs,
                        lastSaved,
                    );
                const ids = merge(tabsRef.current).map((t) => t.id);
                if (ids.length > 0) {
                    setTabs((prev) =>
                        keepPinnedTabsFirst(
                            [
                                ...prev.filter((t) => t.connectionId !== activeConnectionId),
                                ...merge(prev),
                            ],
                            activeConnectionId,
                        ),
                    );
                    // The stored selection may be a tab that was closed here since.
                    setActiveTabIds((prev) => ({
                        ...prev,
                        [activeConnectionId]:
                            [loadedActiveTabId, prev[activeConnectionId]].find(
                                (id) => id && ids.includes(id),
                            ) ?? ids[0],
                    }));
                } else {
                    // Create initial tab if no tabs exist, preserving other connections' tabs
                    const initialTab = createInitialTabState(activeConnectionId);
                    setTabs((prev) => {
                        const tabsFromOtherConnections = prev.filter(
                            (t) => t.connectionId !== activeConnectionId,
                        );
                        return [...tabsFromOtherConnections, initialTab];
                    });
                    setActiveTabIds((prev) => ({
                        ...prev,
                        [activeConnectionId]: initialTab.id,
                    }));
                }
            } catch (e) {
                if (cancelled) return;
                console.error('Failed to load preferences:', e);
                // Fallback: create initial tab, preserving other connections' tabs
                const initialTab = createInitialTabState(activeConnectionId);
                setTabs((prev) => {
                    const tabsFromOtherConnections = prev.filter(
                        (t) => t.connectionId !== activeConnectionId,
                    );
                    return [...tabsFromOtherConnections, initialTab];
                });
                setActiveTabIds((prev) => ({
                    ...prev,
                    [activeConnectionId]: initialTab.id,
                }));
            } finally {
                if (!cancelled) {
                    staleTabsRef.current.delete(activeConnectionId);
                    loadedConnectionIdRef.current = activeConnectionId;
                    setLoadedConnectionId(activeConnectionId);
                    setIsLoading(false);
                }
            }
        };

        void loadPreferences();
        return () => {
            cancelled = true;
        };
    }, [activeConnectionId, client]);

    const createInitialTab = useCallback(
        (partial?: Partial<Tab>): Tab => {
            return createInitialTabState(activeConnectionId, partial);
        },
        [activeConnectionId],
    );

    // Flush all pending notebook saves on app close
    useEffect(() => {
        const handleBeforeUnload = () => {
            flushAllPendingSaves();
        };
        window.addEventListener('beforeunload', handleBeforeUnload);
        return () => window.removeEventListener('beforeunload', handleBeforeUnload);
    }, []);

    // Save tabs to file storage when they change
    useEffect(() => {
        if (
            !activeConnectionId ||
            isLoading ||
            loadedConnectionIdRef.current !== activeConnectionId
        )
            return;

        const connectionTabs = tabs.filter((t) => t.connectionId === activeConnectionId);
        const activeTabId = activeTabIds[activeConnectionId] || null;

        const save = saveTabsToStorage(
            client,
            activeConnectionId,
            connectionTabs,
            activeTabId,
        ).then((saved) => {
            if (saved) lastSavedTabsRef.current.set(activeConnectionId, connectionTabs);
            if (runningSavesRef.current.get(activeConnectionId) === save) {
                runningSavesRef.current.delete(activeConnectionId);
            }
        });
        runningSavesRef.current.set(activeConnectionId, save);
    }, [client, tabs, activeTabIds, activeConnectionId, isLoading]);

    const activeTabId = activeConnectionId ? activeTabIds[activeConnectionId] || null : null;
    const tabsLoaded = activeConnectionId !== null && loadedConnectionId === activeConnectionId;

    const setActiveTabId = useCallback(
        (id: string, options?: {preview?: boolean}) => {
            if (activeConnectionId && id) {
                previewTabs.current[activeConnectionId] = options?.preview ? id : null;
                if (!options?.preview) {
                    const history = recentTabs.current[activeConnectionId] ?? [];
                    recentTabs.current[activeConnectionId] = [
                        id,
                        ...history.filter((entry) => entry !== id),
                    ];
                }
                setActiveTabIds((prev) => ({...prev, [activeConnectionId]: id}));
            }
        },
        [activeConnectionId],
    );

    const getRecentTabIds = useCallback(() => {
        if (!activeConnectionId) return [];
        return orderRecentTabs(
            tabsRef.current.filter((tab) => tab.connectionId === activeConnectionId),
            recentTabs.current[activeConnectionId] ?? [],
        );
    }, [activeConnectionId]);

    const addTab = useCallback(
        (partial?: Partial<Tab>, options?: AddTabOptions) => {
            if (!activeConnectionId) return '';

            if (partial?.type === 'plugin-workspace') {
                // Explorer slots can have a different database scope than this editor.
                if (
                    !partial.pluginId ||
                    !partial.workspaceId ||
                    (partial.connectionId && partial.connectionId !== activeConnectionId)
                )
                    return '';
                const existing = tabsRef.current.find(
                    (tab) =>
                        tab.type === 'plugin-workspace' &&
                        tab.connectionId === activeConnectionId &&
                        tab.pluginId === partial.pluginId &&
                        tab.workspaceId === partial.workspaceId,
                );
                if (existing) {
                    setActiveTabId(existing.id);
                    return existing.id;
                }
                const tab = createInitialTab({
                    ...partial,
                    id: generateTabId(),
                    connectionId: activeConnectionId,
                    title: partial.title || 'Workspace',
                    query: '',
                    activeTable: null,
                    readOnly: true,
                });
                // Reserve immediately so repeated opens before React renders still focus one tab.
                tabsRef.current = [...tabsRef.current, tab];
                setTabs((prev) => [...prev, tab]);
                setActiveTabId(tab.id);
                return tab.id;
            }

            if (!options?.forceNew) {
                const existing = findExistingTableTab(
                    tabsRef.current,
                    activeConnectionId,
                    partial?.activeTable || undefined,
                    partial?.schema,
                    partial?.database,
                );
                if (existing) {
                    setActiveTabId(existing.id);
                    return existing.id;
                }
            }

            const id = generateTabId();
            setTabs((prev) => {
                const title = generateTabTitle(prev, activeConnectionId, partial);
                const newTab = createInitialTab({
                    id,
                    title,
                    connectionId: activeConnectionId,
                    ...partial,
                });
                // A tab inserted after a pinned tab still lands after every pinned tab.
                return keepPinnedTabsFirst(
                    options?.insertAfterId
                        ? insertTabAfter(prev, options.insertAfterId, newTab)
                        : [...prev, newTab],
                    activeConnectionId,
                );
            });
            setActiveTabId(id);
            return id;
        },
        [createInitialTab, activeConnectionId, setActiveTabId],
    );

    // Open (or focus) a notebook tab, possibly belonging to another connection.
    // For the active connection it resolves immediately; otherwise it records the
    // intent and lets the effect below complete it after the target connection's
    // tabs have loaded (the caller is expected to call switchConnection too).
    const resolvePendingNotebook = useCallback(() => {
        const pending = pendingNotebookRef.current;
        if (!pending) return;
        if (isLoading || pending.connectionId !== activeConnectionId) return;
        pendingNotebookRef.current = null;
        const existing = tabsRef.current.find((t) => t.notebookId === pending.notebookId);
        if (existing) {
            setActiveTabId(existing.id);
        } else {
            addTab({type: 'notebook', notebookId: pending.notebookId, title: pending.title});
        }
    }, [isLoading, activeConnectionId, addTab, setActiveTabId]);

    const openNotebook = useCallback(
        (connectionId: string, notebookId: string, title: string) => {
            pendingNotebookRef.current = {connectionId, notebookId, title};
            resolvePendingNotebook();
        },
        [resolvePendingNotebook],
    );

    // Complete a deferred cross-connection notebook open once the connection's
    // tabs have settled (isLoading false + activeConnectionId matches).
    useEffect(() => {
        resolvePendingNotebook();
    }, [resolvePendingNotebook]);

    // A tab asked for from outside this editor, such as the script of a comparison.
    const tabRequest = useSyncExternalStore(subscribeTabRequests, getTabRequest);
    useEffect(() => {
        if (!tabRequest || !tabsLoaded || tabRequest.connectionId !== activeConnectionId) return;
        if (takeTabRequest(tabRequest)) addTab(tabRequest.tab);
    }, [activeConnectionId, addTab, tabRequest, tabsLoaded]);

    // Record tabs closed by the close actions below on their connection's
    // reopen stack. Runs outside the setTabs updater so React strict mode's
    // double invocation cannot push an entry twice.
    const rememberClosedTabs = useCallback((closedIds: string[]) => {
        // A notebook editor discards its debounce on unmount. Hand the last
        // keystroke to the document before either a single or a bulk close.
        const closing = new Set(closedIds);
        if (tabsRef.current.some((tab) => tab.notebookId && closing.has(tab.id))) {
            flushPendingEditorChanges();
        }
        const next = pushClosedTabs(closedTabsRef.current, tabsRef.current, closedIds);
        closedTabsRef.current = next;
        setClosedTabs(next);
    }, []);

    // The guard can wait on the backend and on the user: a close applies to
    // the connection it started on, with that connection's selection when it
    // runs, not the one of the click.
    const activeTabIdsRef = useRef(activeTabIds);
    useLayoutEffect(() => {
        activeTabIdsRef.current = activeTabIds;
    }, [activeTabIds]);
    const selectedTabOf = useCallback(
        (connectionId: string) => activeTabIdsRef.current[connectionId] || null,
        [],
    );
    const selectTab = useCallback(
        (connectionId: string, tabId: string | null) =>
            setActiveTabIds((prevIds) => ({...prevIds, [connectionId]: tabId || ''})),
        [],
    );

    const closeTab = useCallback(
        (connectionId: string, id: string) => {
            rememberClosedTabs([id]);
            // Flush and evict notebook cache for the closed tab
            const closedTab = tabsRef.current.find((t) => t.id === id);
            if (closedTab?.notebookId) {
                evictFromCache(closedTab.notebookId);
            }

            setTabs((prev) => {
                const activeId = selectedTabOf(connectionId);
                const {newTabs, newActiveTabId} = closeTabWithState(
                    prev,
                    connectionId,
                    activeId,
                    id,
                );
                if (newActiveTabId !== activeId) selectTab(connectionId, newActiveTabId);
                return newTabs;
            });
        },
        [rememberClosedTabs, selectedTabOf, selectTab],
    );

    // The bulk closes take the tabs to close, computed once before the
    // transaction guard checked them, so a tab opened meanwhile stays open.
    const closeAllTabs = useCallback(
        (connectionId: string, closedIds: string[]) => {
            rememberClosedTabs(closedIds);
            setTabs((prev) => {
                const {newTabs, newActiveTabId} = closeAllTabsForConnection(
                    prev,
                    connectionId,
                    selectedTabOf(connectionId),
                    closedIds,
                );
                selectTab(connectionId, newActiveTabId);
                return newTabs;
            });
        },
        [rememberClosedTabs, selectedTabOf, selectTab],
    );

    const closeOtherTabs = useCallback(
        (connectionId: string, id: string, closedIds: string[]) => {
            rememberClosedTabs(closedIds);
            setTabs((prev) => {
                const newTabs = closeOtherTabsForConnection(prev, connectionId, id, closedIds);
                // A pinned tab the user selected meanwhile stays open and selected.
                const selected = selectedTabOf(connectionId);
                if (!newTabs.some((tab) => tab.id === selected)) selectTab(connectionId, id);
                return newTabs;
            });
        },
        [rememberClosedTabs, selectedTabOf, selectTab],
    );

    const closeTabsToSide = useCallback(
        (side: typeof closeTabsToLeft, connectionId: string, id: string, closedIds: string[]) => {
            rememberClosedTabs(closedIds);
            setTabs((prev) => {
                const activeId = selectedTabOf(connectionId);
                const {newTabs, newActiveTabId} = side(prev, connectionId, id, activeId, closedIds);
                if (newActiveTabId && newActiveTabId !== activeId) {
                    selectTab(connectionId, newActiveTabId);
                }
                return newTabs;
            });
        },
        [rememberClosedTabs, selectedTabOf, selectTab],
    );

    // Reopen the most recently closed tab of the active connection at its
    // previous position and activate it. Reads both mirrors through refs so
    // two quick presses restore two different tabs (LIFO).
    const reopenClosedTab = useCallback((): string | null => {
        if (!activeConnectionId) return null;
        const {entry, stacks} = popClosedTab(closedTabsRef.current, activeConnectionId);
        if (!entry) return null;
        closedTabsRef.current = stacks;
        setClosedTabs(stacks);

        const {newTabs, tab} = insertReopenedTab(tabsRef.current, activeConnectionId, entry);
        setTabs(keepPinnedTabsFirst(newTabs, activeConnectionId));
        setActiveTabId(tab.id);
        return tab.id;
    }, [activeConnectionId, setActiveTabId]);

    const updateTab = useCallback(
        (id: string, partial: Partial<Tab> | ((tab: Tab) => Partial<Tab>)) => {
            setTabs((prev) => updateTabInList(prev, id, partial));
        },
        [],
    );

    const reorderTab = useCallback(
        (fromTabId: string, insertAt: number) => {
            if (!activeConnectionId) return;
            setTabs((prev) => moveTab(prev, activeConnectionId, fromTabId, insertAt));
        },
        [activeConnectionId],
    );

    const pinTab = useCallback((id: string, pinned: boolean) => {
        setTabs((prev) => setTabPinned(prev, id, pinned));
    }, []);

    const updateResultEntry = useCallback(
        (tabId: string, entryId: string, partial: Partial<QueryResultEntry>) => {
            setTabs((prev) =>
                prev.map((t) =>
                    t.id === tabId && t.results
                        ? {
                              ...t,
                              results: t.results.map((r) =>
                                  r.id === entryId ? {...r, ...partial} : r,
                              ),
                          }
                        : t,
                ),
            );
        },
        [],
    );

    const getSchema = useCallback(
        async (
            connectionId: string,
            schemaVersion?: number,
            schema?: string,
            database?: string,
        ): Promise<TableSchema[]> => {
            const cacheKey = [connectionId, database, schema].filter(Boolean).join(':');
            const cached = schemaCacheRef.current[cacheKey];

            if (shouldUseCachedSchema(cached, schemaVersion)) {
                return cached!.data;
            }

            const generation = schemaGenerationRef.current[connectionId] ?? 0;
            const data = await client.call('get_schema_snapshot', {
                connectionId,
                ...(schema ? {schema} : {}),
                ...(database ? {database} : {}),
            });

            // Update cache in ref (no state update = no re-render). A schema change
            // during the read means the data may predate it: hand it to the caller
            // but leave the cache empty so the next read starts fresh.
            if ((schemaGenerationRef.current[connectionId] ?? 0) === generation) {
                schemaCacheRef.current = {
                    ...schemaCacheRef.current,
                    [cacheKey]: createSchemaCacheEntry(data, schemaVersion || 0),
                };
            }

            return data;
        },
        [client],
    );

    const activeTab = useMemo(() => {
        return getActiveTab(tabs, activeConnectionId, activeTabId);
    }, [tabs, activeTabId, activeConnectionId]);

    const connectionTabs = useMemo(() => {
        return getConnectionTabs(tabs, activeConnectionId);
    }, [tabs, activeConnectionId]);

    const canReopenClosedTab =
        !!activeConnectionId && (closedTabs[activeConnectionId]?.length ?? 0) > 0;

    // Closing a Manual commit console whose transaction holds changes asks
    // first (see TransactionGuardProvider). Other tabs close at once.
    const closingTabIds = useCallback(
        (action: BulkTabCloseAction, tabId?: string) =>
            getBulkClosedTabIds(
                tabsRef.current.filter((tab) => tab.connectionId === activeConnectionId),
                action,
                tabId,
            ),
        [activeConnectionId],
    );
    const guardedClose = useMemo(() => {
        const guard = (closedIds: string[], close: () => void) =>
            guardTabs(
                tabsRef.current.filter((tab) => closedIds.includes(tab.id)),
                close,
            );
        const guardBulk = (
            action: BulkTabCloseAction,
            tabId: string | undefined,
            close: (connectionId: string, ids: string[]) => void,
        ) => {
            if (!activeConnectionId) return;
            const connectionId = activeConnectionId;
            const closedIds = closingTabIds(action, tabId);
            guard(closedIds, () => close(connectionId, closedIds));
        };
        return {
            closeTab: (id: string) => {
                const connectionId =
                    tabsRef.current.find((tab) => tab.id === id)?.connectionId ??
                    activeConnectionId ??
                    '';
                guard([id], () => closeTab(connectionId, id));
            },
            closeAllTabs: () => guardBulk('all', undefined, closeAllTabs),
            closeOtherTabs: (id: string) =>
                guardBulk('others', id, (connectionId, ids) =>
                    closeOtherTabs(connectionId, id, ids),
                ),
            closeTabsToLeft: (id: string) =>
                guardBulk('left', id, (connectionId, ids) =>
                    closeTabsToSide(closeTabsToLeft, connectionId, id, ids),
                ),
            closeTabsToRight: (id: string) =>
                guardBulk('right', id, (connectionId, ids) =>
                    closeTabsToSide(closeTabsToRight, connectionId, id, ids),
                ),
        };
    }, [
        guardTabs,
        closingTabIds,
        activeConnectionId,
        closeTab,
        closeAllTabs,
        closeOtherTabs,
        closeTabsToSide,
    ]);

    const contextValue = useMemo(
        () => ({
            tabs: connectionTabs,
            activeTabId,
            activeTab,
            addTab,
            openNotebook,
            ...guardedClose,
            updateTab,
            reorderTab,
            setTabPinned: pinTab,
            updateResultEntry,
            setActiveTabId,
            getRecentTabIds,
            tabsLoaded,
            reopenClosedTab,
            canReopenClosedTab,
            getSchema,
            getAutoRefreshSchedule,
        }),
        [
            connectionTabs,
            activeTabId,
            activeTab,
            addTab,
            openNotebook,
            guardedClose,
            updateTab,
            reorderTab,
            pinTab,
            updateResultEntry,
            setActiveTabId,
            getRecentTabIds,
            tabsLoaded,
            reopenClosedTab,
            canReopenClosedTab,
            getSchema,
            getAutoRefreshSchedule,
        ],
    );

    return <EditorContext.Provider value={contextValue}>{children}</EditorContext.Provider>;
};
