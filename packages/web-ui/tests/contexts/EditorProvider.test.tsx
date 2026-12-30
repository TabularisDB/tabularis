import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {act, render, renderHook, waitFor} from '@testing-library/react';
import {EditorProvider} from '@/contexts/EditorProvider';
import {useEditor} from '@/hooks/useEditor';
import {useResultChartState} from '@/hooks/useResultChartState';
import {useColumnOrder} from '@/hooks/useColumnOrder';
import {pinResult, resetPinnedResults, usePinnedResult} from '@/hooks/usePinnedResult';
import {buildDuplicatedTab} from '@/utils/editor';
import {getAdjacentTabGap} from '@/utils/tabDnd';
import {createNotebook, flushAllPendingSaves, setNotebookState} from '@/utils/notebookStore';
import {registerPendingEditorFlush} from '@/utils/pendingEditorChanges';
import {DatabaseContext} from '@/contexts/DatabaseContext';
import {TransactionGuardContext} from '@/contexts/TransactionGuardContext';
import {invoke} from '@tauri-apps/api/core';
import React from 'react';
import type {TableSchema} from '@/types/editor';
import {TabularisClientProvider} from '@/contexts/TabularisClientProvider';
import {TabularisClient} from '@/api/client';
import {TauriTransport} from '@/api/transports/tauriTransport';
import {getTabRequest, requestTab, type TabRequest} from '@/utils/tabRequests';
import {createCompareConfig} from '@/utils/dataCompare';
import {getCompareSession, updateCompareSession} from '@/utils/dataCompareStore';
import {result as compareResult} from '../support/dataCompare';

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
}));

describe('EditorProvider', () => {
    const localStorageMock = {
        getItem: vi.fn(),
        setItem: vi.fn(),
        removeItem: vi.fn(),
        clear: vi.fn(),
    };

    const mockSchema: TableSchema[] = [
        {
            name: 'users',
            columns: [
                {name: 'id', data_type: 'INT', is_pk: true, is_nullable: false},
                {name: 'name', data_type: 'VARCHAR', is_pk: false, is_nullable: true},
            ],
            foreign_keys: [],
        },
    ];

    beforeEach(() => {
        Object.defineProperty(window, 'localStorage', {
            value: localStorageMock,
            writable: true,
        });
        localStorageMock.getItem.mockReturnValue(null);

        // Mock invoke to return null for load_editor_preferences by default
        (invoke as ReturnType<typeof vi.fn>).mockImplementation((command: string) => {
            if (command === 'load_editor_preferences') {
                return Promise.resolve(null);
            }
            if (command === 'get_schema_snapshot') {
                return Promise.resolve(mockSchema);
            }
            return Promise.resolve(null);
        });
    });

    // A function gives the connection at each render, so a test can disconnect.
    const createWrapper = (
        connection: string | null | (() => string | null) = 'conn-1',
        client = new TabularisClient(new TauriTransport()),
        openConnectionIds?: () => string[],
    ) => {
        return ({children}: {children: React.ReactNode}) =>
            React.createElement(
                TabularisClientProvider,
                {client},
                React.createElement(
                    DatabaseContext.Provider,
                    {
                        value: {
                            activeConnectionId:
                                typeof connection === 'function' ? connection() : connection,
                            openConnectionIds: openConnectionIds?.() ?? [],
                            activeDriver: 'mysql',
                            activeTable: null,
                            activeConnectionName: 'Test Connection',
                            activeDatabaseName: 'testdb',
                            tables: [],
                            isLoadingTables: false,
                            connect: vi.fn(),
                            disconnect: vi.fn(),
                            setActiveTable: vi.fn(),
                            refreshTables: vi.fn(),
                        },
                    },
                    React.createElement(EditorProvider, null, children),
                ),
            );
    };

    beforeEach(() => {
        vi.resetAllMocks();
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'load_editor_preferences') return Promise.resolve(null);
            if (cmd === 'get_schema_snapshot') return Promise.resolve(mockSchema);
            return Promise.reject(new Error(`Unexpected command: ${cmd}`));
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('should provide initial state with no tabs', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        expect(result.current.tabs).toHaveLength(0);
        expect(result.current.activeTabId).toBeNull();
        expect(result.current.activeTab).toBeNull();
    });

    it('reports the saved tabs as loaded only for the active connection', async () => {
        let connection = 'conn-1';
        const loads: Record<string, (value: null) => void> = {};
        vi.mocked(invoke).mockImplementation((command, args) =>
            command === 'load_editor_preferences'
                ? new Promise((resolve) => {
                      loads[(args as {connectionId: string}).connectionId] = resolve;
                  })
                : Promise.resolve(null),
        );
        const seen: [string, boolean][] = [];
        const {result, rerender} = renderHook(
            () => {
                const editor = useEditor();
                seen.push([connection, editor.tabsLoaded]);
                return editor;
            },
            {wrapper: createWrapper(() => connection)},
        );
        expect(result.current.tabsLoaded).toBe(false);
        await act(async () => loads['conn-1'](null));
        expect(result.current.tabsLoaded).toBe(true);

        connection = 'conn-2';
        rerender();
        expect(result.current.tabsLoaded).toBe(false);
        expect(seen.filter(([id, loaded]) => id === 'conn-2' && loaded)).toEqual([]);
        await act(async () => loads['conn-2'](null));
        expect(result.current.tabsLoaded).toBe(true);
    });

    it('should add a new console tab', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });

        expect(result.current.tabs).toHaveLength(1);
        expect(result.current.tabs[0].title).toBe('Console');
        expect(result.current.tabs[0].type).toBe('console');
        expect(result.current.activeTabId).toBe(result.current.tabs[0].id);
    });

    it('should add multiple console tabs with numbered titles', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });

        expect(result.current.tabs).toHaveLength(3);
        expect(result.current.tabs[0].title).toBe('Console');
        expect(result.current.tabs[1].title).toBe('Console 2');
        expect(result.current.tabs[2].title).toBe('Console 3');
    });

    it('should add a table tab with table name as title', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });

        expect(result.current.tabs).toHaveLength(1);
        expect(result.current.tabs[0].title).toBe('users');
        expect(result.current.tabs[0].type).toBe('table');
        expect(result.current.tabs[0].activeTable).toBe('users');
        expect(result.current.tabs[0].isEditorOpen).toBe(false);
    });

    it('should focus existing table tab instead of creating duplicate', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });

        const firstTabId = result.current.tabs[0].id;

        // Add another tab first
        act(() => {
            result.current.addTab({type: 'console'});
        });

        // Try to add same table again
        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });

        expect(result.current.tabs).toHaveLength(2); // Should not create third tab
        expect(result.current.activeTabId).toBe(firstTabId); // Should focus existing
    });

    it('should insert a forced duplicate immediately after the source tab', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console', title: 'First'});
        });
        act(() => {
            result.current.addTab({
                type: 'table',
                title: 'users',
                activeTable: 'users',
                query: 'SELECT * FROM users WHERE id = :id',
                queryParams: {id: '7'},
                schema: 'public',
                sourceFilePath: '/tmp/users.sql',
                result: {
                    columns: ['id'],
                    rows: [[1]],
                    affected_rows: 1,
                },
            });
        });
        act(() => {
            result.current.addTab({type: 'console', title: 'Last'});
        });

        const sourceId = result.current.tabs[1].id;

        act(() => {
            result.current.addTab(
                {
                    type: 'table',
                    title: 'users (copy)',
                    activeTable: 'users',
                    query: 'SELECT * FROM users WHERE id = :id',
                    queryParams: {id: '7'},
                    schema: 'public',
                },
                {insertAfterId: sourceId, forceNew: true},
            );
        });

        expect(result.current.tabs.map((tab) => tab.title)).toEqual([
            'First',
            'users',
            'users (copy)',
            'Last',
        ]);
        const copy = result.current.tabs[2];
        expect(result.current.activeTabId).toBe(copy.id);
        expect(copy.type).toBe('table');
        expect(copy.query).toBe('SELECT * FROM users WHERE id = :id');
        expect(copy.queryParams).toEqual({id: '7'});
        expect(copy.activeTable).toBe('users');
        expect(copy.schema).toBe('public');
        expect(copy.result).toBeNull();
        expect(copy.sourceFilePath).toBeUndefined();
        expect(copy.notebookId).toBeUndefined();
    });

    it('should keep materialized and readOnly flags on a forced duplicate', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({
                type: 'table',
                title: 'mv_orders',
                activeTable: 'mv_orders',
                query: 'SELECT * FROM mv_orders',
                schema: 'public',
                materialized: true,
                result: {
                    columns: ['id'],
                    rows: [[1]],
                    affected_rows: 1,
                },
                error: 'boom',
                isLoading: true,
            });
        });

        const source = result.current.tabs[0];
        const duplicate = buildDuplicatedTab(source);

        act(() => {
            result.current.addTab(duplicate ?? undefined, {
                insertAfterId: source.id,
                forceNew: true,
            });
        });

        const copy = result.current.tabs[1];
        expect(copy.id).not.toBe(source.id);
        expect(copy.title).toBe('mv_orders (copy)');
        expect(copy.type).toBe('table');
        expect(copy.materialized).toBe(true);
        expect(copy.readOnly).toBeUndefined();
        expect(copy.query).toBe('SELECT * FROM mv_orders');
        expect(copy.activeTable).toBe('mv_orders');
        expect(copy.schema).toBe('public');
        expect(copy.result).toBeNull();
        expect(copy.error).toBe('');
        expect(copy.isLoading).toBe(false);

        act(() => {
            result.current.addTab({
                type: 'console',
                title: 'trg_audit Definition',
                query: 'CREATE TRIGGER trg_audit',
                activeTable: null,
                readOnly: true,
                error: 'boom',
                isLoading: true,
            });
        });

        const definition = result.current.tabs[2];
        const definitionCopy = buildDuplicatedTab(definition);

        act(() => {
            result.current.addTab(definitionCopy ?? undefined, {
                insertAfterId: definition.id,
                forceNew: true,
            });
        });

        const readOnlyCopy = result.current.tabs[3];
        expect(readOnlyCopy.id).not.toBe(definition.id);
        expect(readOnlyCopy.title).toBe('trg_audit Definition (copy)');
        expect(readOnlyCopy.type).toBe('console');
        expect(readOnlyCopy.readOnly).toBe(true);
        expect(readOnlyCopy.materialized).toBeUndefined();
        expect(readOnlyCopy.result).toBeNull();
        expect(readOnlyCopy.error).toBe('');
        expect(readOnlyCopy.isLoading).toBe(false);
    });

    it('should add a query builder tab', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'query_builder'});
        });

        expect(result.current.tabs).toHaveLength(1);
        expect(result.current.tabs[0].title).toBe('Visual Query');
        expect(result.current.tabs[0].type).toBe('query_builder');
    });

    it('should close a tab', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });

        const tabId = result.current.tabs[0].id;

        act(() => {
            result.current.closeTab(tabId);
        });

        expect(result.current.tabs).toHaveLength(1);
        expect(result.current.activeTabId).not.toBe(tabId);
    });

    it('opens a requested console once the saved tabs of its connection are in', async () => {
        let finishLoading: (value: unknown) => void = () => {};
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'load_editor_preferences'
                ? new Promise((resolve) => {
                      finishLoading = resolve;
                  })
                : Promise.resolve(null),
        );
        const {result} = renderHook(() => useEditor(), {wrapper: createWrapper('conn-1')});
        act(() => {
            requestTab({
                connectionId: 'conn-1',
                tab: {
                    type: 'console',
                    title: 'Sync',
                    query: 'DELETE FROM a;',
                    transactionMode: 'manual',
                },
            });
        });
        expect(result.current.tabs).toHaveLength(0);

        await act(async () => finishLoading(null));

        await waitFor(() =>
            expect(result.current.activeTab).toMatchObject({
                type: 'console',
                title: 'Sync',
                query: 'DELETE FROM a;',
                connectionId: 'conn-1',
                transactionMode: 'manual',
            }),
        );
        expect(getTabRequest()).toBeNull();
    });

    it('leaves a tab request alone while another connection is active', async () => {
        const {result} = renderHook(() => useEditor(), {wrapper: createWrapper('conn-1')});
        const request: TabRequest = {
            connectionId: 'conn-2',
            tab: {type: 'console', title: 'Sync', query: 'SELECT 1;'},
        };
        act(() => requestTab(request));
        await waitFor(() => expect(result.current.tabsLoaded).toBe(true));

        expect(result.current.tabs.filter((tab) => tab.title === 'Sync')).toHaveLength(0);
        expect(getTabRequest()).toBe(request);
        act(() => requestTab(null));
    });

    it('gives a requested tab to the split pane, not to the editor around it', async () => {
        vi.mocked(invoke).mockResolvedValue(null);
        const Outer = createWrapper('conn-1');
        const seen: Record<string, ReturnType<typeof useEditor>> = {};
        const Probe = ({name}: {name: string}) => {
            seen[name] = useEditor();
            return null;
        };
        render(
            <Outer>
                <Probe name="around" />
                <EditorProvider>
                    <Probe name="pane" />
                </EditorProvider>
            </Outer>,
        );
        await waitFor(() => {
            expect(seen.around.tabsLoaded).toBe(true);
            expect(seen.pane.tabsLoaded).toBe(true);
        });

        act(() => requestTab({connectionId: 'conn-1', tab: {type: 'compare', title: 'orders ⇄'}}));

        expect(seen.pane.activeTab).toMatchObject({type: 'compare', title: 'orders ⇄'});
        expect(seen.around.tabs.filter(({type}) => type === 'compare')).toHaveLength(0);
    });

    it('drops the comparison of a closed compare tab', async () => {
        vi.mocked(invoke).mockResolvedValue(null);
        const {result} = renderHook(() => useEditor(), {wrapper: createWrapper('conn-1')});
        act(() => {
            result.current.addTab({type: 'compare', title: 'a ⇄ b'});
            result.current.addTab({type: 'console'});
        });
        const tab = result.current.tabs.find(({type}) => type === 'compare');
        act(() =>
            updateCompareSession(tab!.id, {
                result: {value: compareResult(), config: createCompareConfig()},
            }),
        );

        act(() => result.current.closeTab(tab!.id));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('release_data_compare', {compareId: 'run-1'}),
        );
        expect(getCompareSession(tab!.id).result).toBeNull();
    });

    it('stops a running comparison when a disconnect clears the tabs', async () => {
        vi.mocked(invoke).mockResolvedValue(null);
        let connectionId: string | null = 'conn-1';
        const {result, rerender} = renderHook(() => useEditor(), {
            wrapper: createWrapper(() => connectionId),
        });
        act(() => {
            result.current.addTab({type: 'compare', title: 'a ⇄ b'});
        });
        const tab = result.current.tabs.find(({type}) => type === 'compare');
        act(() =>
            updateCompareSession(tab!.id, {
                run: {compareId: 'run-2', progress: null, cancelling: false},
            }),
        );

        connectionId = null;
        rerender();

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('cancel_data_compare', {compareId: 'run-2'}),
        );
    });

    it("releases a closed tab's query session on its connection", async () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        const tabId = result.current.tabs[0].id;

        act(() => {
            result.current.closeTab(tabId);
        });

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('release_query_session', {
                connectionId: 'conn-1',
                sessionId: tabId,
            }),
        );
        expect(invoke).not.toHaveBeenCalledWith(
            'release_query_session',
            expect.objectContaining({sessionId: result.current.tabs[0].id}),
        );
    });

    it("forgets a closed tab's result chart view", async () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});
        // Wait for the preferences load to create the initial tab, or it
        // replaces the tabs added below.
        await waitFor(() => expect(result.current.tabs).toHaveLength(1));

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        const [closed, kept] = result.current.tabs.slice(-2).map((tab) => tab.id);
        const chart = renderHook(() => ({
            closed: useResultChartState(closed),
            closedEntry: useResultChartState(`${closed}-result-0`),
            kept: useResultChartState(kept),
        }));
        act(() => {
            chart.result.current.closed.setView('chart');
            chart.result.current.closedEntry.setView('chart');
            chart.result.current.kept.setView('chart');
        });

        act(() => {
            result.current.closeTab(closed);
        });

        await waitFor(() => expect(chart.result.current.closed.view).toBe('grid'));
        expect(chart.result.current.closedEntry.view).toBe('grid');
        expect(chart.result.current.kept.view).toBe('chart');
    });

    it("forgets a closed tab's column order", async () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});
        await waitFor(() => expect(result.current.tabs).toHaveLength(1));

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        const [closed, kept] = result.current.tabs.slice(-2).map((tab) => tab.id);
        const columns = ['a', 'b'];
        const orders = renderHook(() => ({
            closed: useColumnOrder(closed, columns),
            closedEntry: useColumnOrder(`${closed}-result-0`, columns),
            kept: useColumnOrder(kept, columns),
        }));
        act(() => {
            orders.result.current.closed.setOrder([1, 0]);
            orders.result.current.closedEntry.setOrder([1, 0]);
            orders.result.current.kept.setOrder([1, 0]);
        });

        act(() => {
            result.current.closeTab(closed);
        });

        await waitFor(() => expect(orders.result.current.closed.order).toEqual([0, 1]));
        expect(orders.result.current.closedEntry.order).toEqual([0, 1]);
        expect(orders.result.current.kept.order).toEqual([1, 0]);
    });

    describe('pinned results', () => {
        const pinned = (connectionId: string) => ({
            columns: ['id'],
            rows: [[1]],
            capturedAt: 0,
            page: null,
            truncated: false,
            maskedColumns: [],
            connectionId,
            tableName: null,
        });
        beforeEach(() => {
            resetPinnedResults();
        });

        it("forgets a closed tab's pin and keeps the others", async () => {
            const wrapper = createWrapper('conn-1', undefined, () => ['conn-1']);
            const {result} = renderHook(() => useEditor(), {wrapper});
            await waitFor(() => expect(result.current.tabs).toHaveLength(1));
            act(() => {
                result.current.addTab({type: 'console'});
            });
            const [kept, closed] = result.current.tabs.map((tab) => tab.id);
            const pins = renderHook(() => ({
                kept: usePinnedResult(kept),
                closed: usePinnedResult(closed),
            }));
            act(() => {
                pinResult(kept, pinned('conn-1'));
                pinResult(closed, pinned('conn-1'));
            });

            act(() => {
                result.current.closeTab(closed);
            });

            await waitFor(() => expect(pins.result.current.closed).toBeNull());
            expect(pins.result.current.kept).not.toBeNull();
        });

        it('forgets the pins of a connection once it is closed, even while another stays active', async () => {
            let open = ['conn-1', 'conn-2'];
            const wrapper = createWrapper('conn-1', undefined, () => open);
            const {result, rerender} = renderHook(() => useEditor(), {wrapper});
            await waitFor(() => expect(result.current.tabs).toHaveLength(1));
            const tabId = result.current.tabs[0].id;
            const pins = renderHook(() => ({
                active: usePinnedResult(tabId),
                other: usePinnedResult('conn-2-tab'),
            }));
            act(() => {
                pinResult(tabId, pinned('conn-1'));
                pinResult('conn-2-tab', pinned('conn-2'));
            });

            open = ['conn-1'];
            rerender();

            await waitFor(() => expect(pins.result.current.other).toBeNull());
            expect(pins.result.current.active).not.toBeNull();
        });

        it('forgets the pins when a disconnect clears the tabs', async () => {
            let connectionId: string | null = 'conn-1';
            // The open list is left unchanged, so only the cleared tabs can drop the pin.
            const wrapper = createWrapper(
                () => connectionId,
                undefined,
                () => ['conn-1'],
            );
            const {result, rerender} = renderHook(() => useEditor(), {wrapper});
            await waitFor(() => expect(result.current.tabs).toHaveLength(1));
            const tabId = result.current.tabs[0].id;
            const pin = renderHook(() => usePinnedResult(tabId));
            act(() => pinResult(tabId, pinned('conn-1')));

            connectionId = null;
            rerender();

            await waitFor(() => expect(result.current.tabs).toHaveLength(0));
            await waitFor(() => expect(pin.result.current).toBeNull());
        });
    });

    it('forgets column orders when a disconnect clears the tabs, and releases no session', async () => {
        let connectionId: string | null = 'conn-1';
        const wrapper = createWrapper(() => connectionId);
        const {result, rerender} = renderHook(() => useEditor(), {wrapper});
        await waitFor(() => expect(result.current.tabs).toHaveLength(1));
        const tabId = result.current.tabs[0].id;
        const order = renderHook(() => useColumnOrder(tabId, ['a', 'b']));
        act(() => {
            order.result.current.setOrder([1, 0]);
        });
        expect(order.result.current.order).toEqual([1, 0]);

        // The saved tabs return on reconnecting, without their results.
        connectionId = null;
        rerender();

        await waitFor(() => expect(result.current.tabs).toHaveLength(0));
        await waitFor(() => expect(order.result.current.order).toEqual([0, 1]));
        // The backend releases a disconnected connection's sessions itself, and a
        // detached window continues them.
        expect(invoke).not.toHaveBeenCalledWith('release_query_session', expect.anything());
    });

    it('should return empty tabs when closing last tab', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });

        const tabId = result.current.tabs[0].id;

        act(() => {
            result.current.closeTab(tabId);
        });

        expect(result.current.tabs).toHaveLength(0);
    });

    it.each(['single', 'all'])(
        'persists the last buffered notebook edit on %s tab close',
        async (mode) => {
            vi.mocked(invoke).mockResolvedValue(null);
            const {result} = renderHook(() => useEditor(), {wrapper: createWrapper()});
            const {notebookId} = await createNotebook(
                'Saved',
                'conn-1',
                new TabularisClient(new TauriTransport()),
            );
            act(() => {
                result.current.openNotebook('conn-1', notebookId, 'Saved');
            });
            await waitFor(() =>
                expect(result.current.tabs.some((tab) => tab.notebookId === notebookId)).toBe(true),
            );
            const id = result.current.tabs.find((tab) => tab.notebookId === notebookId)!.id;
            const unregister = registerPendingEditorFlush(() =>
                setNotebookState(notebookId, {
                    cells: [{id: 'edited', type: 'sql', content: 'SELECT 99'}],
                }),
            );
            try {
                act(() =>
                    mode === 'single' ? result.current.closeTab(id) : result.current.closeAllTabs(),
                );
            } finally {
                unregister();
            }
            await flushAllPendingSaves();
            expect(invoke).toHaveBeenCalledWith('save_notebook', {
                connectionId: 'conn-1',
                notebookId,
                content: expect.stringContaining('SELECT 99'),
            });
        },
    );

    it('should close all tabs for connection', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });
        act(() => {
            result.current.addTab({type: 'query_builder'});
        });

        expect(result.current.tabs).toHaveLength(3);

        act(() => {
            result.current.closeAllTabs();
        });

        expect(result.current.tabs).toHaveLength(0);
    });

    it('should close other tabs', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });
        act(() => {
            result.current.addTab({type: 'query_builder'});
        });

        const keepTabId = result.current.tabs[1].id;

        act(() => {
            result.current.closeOtherTabs(keepTabId);
        });

        expect(result.current.tabs).toHaveLength(1);
        expect(result.current.tabs[0].id).toBe(keepTabId);
        expect(result.current.activeTabId).toBe(keepTabId);
    });

    it('should close tabs to the left', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });
        act(() => {
            result.current.addTab({type: 'query_builder'});
        });

        const targetId = result.current.tabs[1].id;

        act(() => {
            result.current.setActiveTabId(targetId);
        });

        act(() => {
            result.current.closeTabsToLeft(targetId);
        });

        expect(result.current.tabs).toHaveLength(2);
        expect(result.current.tabs[0].id).toBe(targetId);
    });

    it('should close tabs to the right', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });
        act(() => {
            result.current.addTab({type: 'query_builder'});
        });

        const targetId = result.current.tabs[1].id;

        act(() => {
            result.current.setActiveTabId(targetId);
        });

        act(() => {
            result.current.closeTabsToRight(targetId);
        });

        expect(result.current.tabs).toHaveLength(2);
        // After closing tabs to the right of the table tab, we should have console and table
        expect(result.current.tabs[0].type).toBe('console');
        expect(result.current.tabs[1].type).toBe('table');
    });

    it("moves a tab one position left or right, keeping the active tab and the tab's content", () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });

        const [firstId, middleId, lastId] = result.current.tabs.map((t) => t.id);
        const liveResult = {columns: ['id'], rows: [[1]], affected_rows: 0};
        act(() => {
            result.current.updateTab(middleId, {
                query: 'SELECT * FROM users',
                result: liveResult,
                pendingChanges: {'1': {pkOriginalValue: 1, changes: {name: 'Ada'}}},
            });
            result.current.setActiveTabId(firstId);
        });
        const middleTab = result.current.tabs[1];

        const moveMiddle = (direction: 'left' | 'right') => {
            const gap = getAdjacentTabGap(result.current.tabs, 'conn-1', middleId, direction);
            expect(gap).not.toBeNull();
            act(() => {
                result.current.reorderTab(middleId, gap!);
            });
        };

        moveMiddle('right');
        expect(result.current.tabs.map((t) => t.id)).toEqual([firstId, lastId, middleId]);
        expect(getAdjacentTabGap(result.current.tabs, 'conn-1', middleId, 'right')).toBeNull();

        moveMiddle('left');
        moveMiddle('left');
        expect(result.current.tabs.map((t) => t.id)).toEqual([middleId, firstId, lastId]);
        expect(getAdjacentTabGap(result.current.tabs, 'conn-1', middleId, 'left')).toBeNull();

        expect(result.current.activeTabId).toBe(firstId);
        expect(result.current.tabs[0]).toEqual(middleTab);
    });

    it('should update tab properties', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });

        const tabId = result.current.tabs[0].id;

        act(() => {
            result.current.updateTab(tabId, {
                title: 'Updated Title',
                query: 'SELECT * FROM users',
            });
        });

        expect(result.current.tabs[0].title).toBe('Updated Title');
        expect(result.current.tabs[0].query).toBe('SELECT * FROM users');
    });

    it('keeps the tab the user selected while a guarded close waited', () => {
        let proceed = () => {};
        const guard = {
            guardTabs: (_tabs: unknown, next: () => void) => {
                proceed = next;
            },
            guardConnection: (_connectionId: string, next: () => void) => next(),
        };
        const editor = createWrapper('conn-1');
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(
                TransactionGuardContext.Provider,
                {value: guard},
                React.createElement(editor, null, children),
            );
        const {result} = renderHook(() => useEditor(), {wrapper});
        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        const [first, closed, selected] = result.current.tabs.map((tab) => tab.id);
        act(() => {
            result.current.setActiveTabId(closed);
        });

        act(() => {
            result.current.closeTab(closed);
        });
        act(() => {
            result.current.setActiveTabId(selected);
        });
        act(() => proceed());

        expect(result.current.tabs.map((tab) => tab.id)).toEqual([first, selected]);
        expect(result.current.activeTabId).toBe(selected);
    });

    it('keeps a pinned tab the user selected while Close Others waited', () => {
        let proceed = () => {};
        const guard = {
            guardTabs: (_tabs: unknown, next: () => void) => {
                proceed = next;
            },
            guardConnection: (_connectionId: string, next: () => void) => next(),
        };
        const editor = createWrapper('conn-1');
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(
                TransactionGuardContext.Provider,
                {value: guard},
                React.createElement(editor, null, children),
            );
        const {result} = renderHook(() => useEditor(), {wrapper});
        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        const [pinned, kept, closed] = result.current.tabs.map((tab) => tab.id);
        act(() => {
            result.current.setTabPinned(pinned, true);
        });

        act(() => {
            result.current.closeOtherTabs(kept);
        });
        act(() => {
            result.current.setActiveTabId(pinned);
        });
        act(() => proceed());

        expect(result.current.tabs.map((tab) => tab.id)).not.toContain(closed);
        expect(result.current.activeTabId).toBe(pinned);
    });

    it('applies a guarded bulk close to the connection it started on', async () => {
        let proceed = () => {};
        const guard = {
            guardTabs: (_tabs: unknown, next: () => void) => {
                proceed = next;
            },
            guardConnection: (_connectionId: string, next: () => void) => next(),
        };
        const conn = {current: 'conn-1'};
        const editor = createWrapper(() => conn.current);
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(
                TransactionGuardContext.Provider,
                {value: guard},
                React.createElement(editor, null, children),
            );
        const {result, rerender} = renderHook(() => useEditor(), {wrapper});
        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });
        const [kept, closed] = result.current.tabs.map((tab) => tab.id);

        act(() => {
            result.current.closeOtherTabs(kept);
        });
        conn.current = 'conn-2';
        rerender();
        await waitFor(() => expect(result.current.activeTabId).not.toBeNull());
        const otherTab = result.current.activeTabId;
        act(() => proceed());

        expect(result.current.activeTabId).toBe(otherTab);
        conn.current = 'conn-1';
        rerender();
        expect(result.current.tabs.map((tab) => tab.id)).toEqual([kept]);
        expect(result.current.tabs.map((tab) => tab.id)).not.toContain(closed);
        expect(result.current.activeTabId).toBe(kept);
    });

    it('should set active tab', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });

        const firstTabId = result.current.tabs[0].id;

        act(() => {
            result.current.setActiveTabId(firstTabId);
        });

        expect(result.current.activeTabId).toBe(firstTabId);
        expect(result.current.activeTab?.id).toBe(firstTabId);
    });

    it('should get schema from backend on cache miss', async () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        let schema: TableSchema[] = [];
        await act(async () => {
            schema = await result.current.getSchema('conn-1');
        });

        expect(schema).toEqual(mockSchema);
        expect(invoke).toHaveBeenCalledWith('get_schema_snapshot', {
            connectionId: 'conn-1',
        });
    });

    it('should use cached schema on subsequent calls', async () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        // First call - should hit backend
        await act(async () => {
            await result.current.getSchema('conn-1', 1);
        });

        const schemaCallsAfterFirst = (invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
            (call) => call[0] === 'get_schema_snapshot',
        ).length;
        expect(schemaCallsAfterFirst).toBe(1);

        // Second call - should use cache
        let schema: TableSchema[] = [];
        await act(async () => {
            schema = await result.current.getSchema('conn-1', 1);
        });

        const schemaCallsAfterSecond = (invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
            (call) => call[0] === 'get_schema_snapshot',
        ).length;
        expect(schemaCallsAfterSecond).toBe(1); // No additional backend call
        expect(schema).toEqual(mockSchema);
    });

    it('should refetch schema when version changes', async () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        // First call
        await act(async () => {
            await result.current.getSchema('conn-1', 1);
        });

        const schemaCallsAfterFirst = (invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
            (call) => call[0] === 'get_schema_snapshot',
        ).length;
        expect(schemaCallsAfterFirst).toBe(1);

        // Second call with different version
        await act(async () => {
            await result.current.getSchema('conn-1', 2);
        });

        const schemaCallsAfterSecond = (invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
            (call) => call[0] === 'get_schema_snapshot',
        ).length;
        expect(schemaCallsAfterSecond).toBe(2);
    });

    it('should refetch schema when cache is stale', async () => {
        vi.useFakeTimers();
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        // First call
        await act(async () => {
            await result.current.getSchema('conn-1');
        });

        const schemaCallsAfterFirst = (invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
            (call) => call[0] === 'get_schema_snapshot',
        ).length;
        expect(schemaCallsAfterFirst).toBe(1);

        // Advance time by 6 minutes (cache expires at 5 minutes)
        vi.advanceTimersByTime(6 * 60 * 1000);

        // Second call - cache should be stale
        await act(async () => {
            await result.current.getSchema('conn-1');
        });

        const schemaCallsAfterSecond = (invoke as ReturnType<typeof vi.fn>).mock.calls.filter(
            (call) => call[0] === 'get_schema_snapshot',
        ).length;
        expect(schemaCallsAfterSecond).toBe(2);

        vi.useRealTimers();
    });

    it('drops the cached schema of a connection whose schema changed (#1787)', async () => {
        const client = new TabularisClient(new TauriTransport());
        const handlers: Array<(payload: {connectionId: string}) => void> = [];
        vi.spyOn(client, 'subscribe').mockImplementation(((
            event: string,
            handler: (payload: {connectionId: string}) => void,
        ) => {
            if (event === 'schema-changed') handlers.push(handler);
            return Promise.resolve(() => undefined);
        }) as unknown as typeof client.subscribe);
        const {result} = renderHook(() => useEditor(), {
            wrapper: createWrapper('conn-1', client),
        });
        const snapshotCalls = () =>
            vi.mocked(invoke).mock.calls.filter((call) => call[0] === 'get_schema_snapshot').length;

        await act(async () => {
            await result.current.getSchema('conn-1');
            await result.current.getSchema('conn-2');
        });
        expect(snapshotCalls()).toBe(2);

        act(() => handlers.forEach((handler) => handler({connectionId: 'conn-1'})));

        await act(async () => {
            await result.current.getSchema('conn-1');
            await result.current.getSchema('conn-2');
        });
        expect(snapshotCalls()).toBe(3);
    });

    it('does not cache a snapshot that began before a schema change (#1787)', async () => {
        const client = new TabularisClient(new TauriTransport());
        const handlers: Array<(payload: {connectionId: string}) => void> = [];
        vi.spyOn(client, 'subscribe').mockImplementation(((
            event: string,
            handler: (payload: {connectionId: string}) => void,
        ) => {
            if (event === 'schema-changed') handlers.push(handler);
            return Promise.resolve(() => undefined);
        }) as unknown as typeof client.subscribe);
        const {result} = renderHook(() => useEditor(), {
            wrapper: createWrapper('conn-1', client),
        });
        const snapshotCalls = () =>
            vi.mocked(invoke).mock.calls.filter((call) => call[0] === 'get_schema_snapshot').length;

        const base = vi.mocked(invoke).getMockImplementation();
        let release!: (tables: unknown[]) => void;
        let held = false;
        vi.mocked(invoke).mockImplementation(((command: string, args?: unknown) => {
            if (command === 'get_schema_snapshot' && !held) {
                held = true;
                return new Promise((resolve) => {
                    release = resolve;
                });
            }
            return base ? base(command, args as never) : Promise.resolve(undefined);
        }) as never);

        let pending!: Promise<unknown>;
        act(() => {
            pending = result.current.getSchema('conn-1');
        });
        await waitFor(() => expect(snapshotCalls()).toBe(1));

        // The change lands while the first read is still on its way.
        act(() => handlers.forEach((handler) => handler({connectionId: 'conn-1'})));
        await act(async () => {
            release([]);
            await pending;
        });

        await act(async () => {
            await result.current.getSchema('conn-1');
        });
        expect(snapshotCalls(), 'the stale read was not kept').toBe(2);
    });

    it('should not add tabs when not connected', () => {
        const wrapper = createWrapper(null);
        const {result} = renderHook(() => useEditor(), {wrapper});

        let tabId = '';
        act(() => {
            tabId = result.current.addTab({type: 'console'});
        });

        expect(result.current.tabs).toHaveLength(0);
        expect(tabId).toBe('');
    });

    it('should only show tabs for active connection', () => {
        // Create wrapper with conn-1 as active
        const wrapperConn1 = createWrapper('conn-1');
        const {result: resultConn1} = renderHook(() => useEditor(), {
            wrapper: wrapperConn1,
        });

        // Add tabs for conn-1
        act(() => {
            resultConn1.current.addTab({type: 'console'});
        });
        act(() => {
            resultConn1.current.addTab({type: 'table', activeTable: 'users'});
        });

        expect(resultConn1.current.tabs).toHaveLength(2);

        // Now switch to different connection
        const wrapperConn2 = createWrapper('conn-2');
        const {result: resultConn2} = renderHook(() => useEditor(), {
            wrapper: wrapperConn2,
        });

        // Should show no tabs for conn-2
        expect(resultConn2.current.tabs).toHaveLength(0);
    });

    it('reopens the last closed tab at its previous position and activates it (#866)', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        act(() => {
            result.current.addTab({type: 'console'});
        });
        act(() => {
            result.current.addTab({type: 'table', activeTable: 'users'});
        });
        act(() => {
            result.current.addTab({type: 'console'});
        });

        const tableTabId = result.current.tabs[1].id;
        act(() => {
            result.current.updateTab(tableTabId, {query: 'SELECT * FROM users'});
        });

        act(() => {
            result.current.closeTab(tableTabId);
        });

        expect(result.current.tabs).toHaveLength(2);
        expect(result.current.canReopenClosedTab).toBe(true);

        let restoredId: string | null = null;
        act(() => {
            restoredId = result.current.reopenClosedTab();
        });

        expect(restoredId).toBe(tableTabId);
        expect(result.current.tabs).toHaveLength(3);
        expect(result.current.tabs[1].id).toBe(tableTabId);
        expect(result.current.tabs[1].activeTable).toBe('users');
        expect(result.current.tabs[1].query).toBe('SELECT * FROM users');
        expect(result.current.activeTabId).toBe(tableTabId);
    });

    it('restores two quick closes in LIFO order and then reports nothing to reopen', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        for (let i = 0; i < 3; i++) {
            act(() => {
                result.current.addTab({type: 'console'});
            });
        }
        const [firstId, secondId, thirdId] = result.current.tabs.map((t) => t.id);

        act(() => {
            result.current.closeTab(firstId);
        });
        act(() => {
            result.current.closeTab(secondId);
        });

        expect(result.current.tabs).toHaveLength(1);

        let firstReopen: string | null = null;
        let secondReopen: string | null = null;
        act(() => {
            firstReopen = result.current.reopenClosedTab();
        });
        act(() => {
            secondReopen = result.current.reopenClosedTab();
        });

        // Newest close comes back first. Each close records the index relative to
        // the list as it stood, so LIFO reopens rebuild the original order.
        expect(firstReopen).toBe(secondId);
        expect(secondReopen).toBe(firstId);
        expect(result.current.tabs.map((t) => t.id)).toEqual([firstId, secondId, thirdId]);
        expect(result.current.canReopenClosedTab).toBe(false);
        act(() => {
            expect(result.current.reopenClosedTab()).toBeNull();
        });
    });

    it('pushes closeOtherTabs victims so the right-most reopens first', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        for (let i = 0; i < 3; i++) {
            act(() => {
                result.current.addTab({type: 'console'});
            });
        }
        const [keepId, secondId, thirdId] = result.current.tabs.map((t) => t.id);

        act(() => {
            result.current.closeOtherTabs(keepId);
        });

        expect(result.current.tabs).toHaveLength(1);

        act(() => {
            result.current.reopenClosedTab();
        });
        act(() => {
            result.current.reopenClosedTab();
        });

        expect(result.current.tabs.map((t) => t.id)).toEqual([keepId, secondId, thirdId]);
    });

    it('pins a tab to the front and keeps it open on Close all tabs (#1304)', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        for (let i = 0; i < 3; i++) {
            act(() => {
                result.current.addTab({type: 'console'});
            });
        }
        const [firstId, secondId, thirdId] = result.current.tabs.map((t) => t.id);

        act(() => {
            result.current.setTabPinned(thirdId, true);
        });
        expect(result.current.tabs.map((t) => t.id)).toEqual([thirdId, firstId, secondId]);

        act(() => {
            result.current.setActiveTabId(firstId);
        });
        act(() => {
            result.current.closeAllTabs();
        });

        // The pinned tab stays open and takes over from the closed active tab.
        expect(result.current.tabs.map((t) => t.id)).toEqual([thirdId]);
        expect(result.current.activeTabId).toBe(thirdId);

        // Only the closed tabs can be reopened.
        act(() => {
            result.current.reopenClosedTab();
        });
        act(() => {
            result.current.reopenClosedTab();
        });
        expect(result.current.canReopenClosedTab).toBe(false);
        expect(result.current.tabs.map((t) => t.id)).toEqual([thirdId, firstId, secondId]);
    });

    it('opens a duplicate of a pinned tab after every pinned tab (#1304)', () => {
        const wrapper = createWrapper('conn-1');
        const {result} = renderHook(() => useEditor(), {wrapper});

        for (let i = 0; i < 3; i++) {
            act(() => {
                result.current.addTab({type: 'console'});
            });
        }
        const [firstId, secondId, thirdId] = result.current.tabs.map((t) => t.id);
        act(() => {
            result.current.setTabPinned(firstId, true);
        });
        act(() => {
            result.current.setTabPinned(secondId, true);
        });

        let copyId = '';
        act(() => {
            copyId = result.current.addTab(
                {type: 'console'},
                {insertAfterId: firstId, forceNew: true},
            );
        });

        expect(result.current.tabs.map((t) => t.id)).toEqual([firstId, secondId, copyId, thirdId]);
    });

    it('retains provider-owned pendingOriginalValues across sibling-route unmounts of the Editor consumer', async () => {
        const wrapper = createWrapper('conn-1');
        let editorApi: ReturnType<typeof useEditor> | null = null;
        let seenOriginals: Record<string, Record<string, unknown>> | undefined;

        function EditorChild({captureTabId}: {captureTabId?: string}) {
            const api = useEditor();
            editorApi = api;
            if (captureTabId) {
                seenOriginals = api.tabs.find((t) => t.id === captureTabId)?.pendingOriginalValues;
            }
            return null;
        }

        const view = render(React.createElement(wrapper, null, React.createElement(EditorChild)));

        await waitFor(() => expect(editorApi?.tabs).toHaveLength(1));
        const tabId = editorApi!.tabs[0].id;
        const originals = {'{"id":1}': {name: 'Alice'}};

        act(() => {
            editorApi!.updateTab(tabId, {
                pendingChanges: {
                    '{"id":1}': {pkOriginalValue: {id: 1}, changes: {name: 'Bob'}},
                },
                pendingOriginalValues: originals,
            });
        });

        // Simulate navigating away to Settings (unmounts Editor child, keeps EditorProvider mounted).
        view.rerender(React.createElement(wrapper, null, React.createElement('div')));
        // Simulate returning to Editor.
        view.rerender(
            React.createElement(
                wrapper,
                null,
                React.createElement(EditorChild, {captureTabId: tabId}),
            ),
        );

        expect(seenOriginals).toEqual(originals);
    });
});

describe('EditorProvider pinned tabs in storage (#1304)', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'load_editor_preferences') {
                return Promise.resolve({
                    tabs: [
                        {id: 'scratch', title: 'Scratch', type: 'console', connectionId: 'conn-1'},
                        {
                            id: 'sessions',
                            title: 'Sessions',
                            type: 'console',
                            connectionId: 'conn-1',
                            pinned: true,
                        },
                    ],
                    active_tab_id: 'scratch',
                });
            }
            if (cmd === 'save_editor_preferences') {
                return Promise.resolve(undefined);
            }
            return Promise.resolve(null);
        });
    });

    it('restores pinned tabs first and saves the pinned state', async () => {
        const client = new TabularisClient(new TauriTransport());
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(
                TabularisClientProvider,
                {client},
                React.createElement(
                    DatabaseContext.Provider,
                    {
                        value: {
                            activeConnectionId: 'conn-1',
                            activeDriver: 'mysql',
                            activeTable: null,
                            activeConnectionName: 'Test Connection',
                            activeDatabaseName: 'testdb',
                            tables: [],
                            isLoadingTables: false,
                            connect: vi.fn(),
                            disconnect: vi.fn(),
                            setActiveTable: vi.fn(),
                            refreshTables: vi.fn(),
                        },
                    },
                    React.createElement(EditorProvider, null, children),
                ),
            );
        const {result} = renderHook(() => useEditor(), {wrapper});

        await waitFor(() => expect(result.current.tabs).toHaveLength(2));
        expect(result.current.tabs.map((t) => [t.id, t.pinned])).toEqual([
            ['sessions', true],
            ['scratch', undefined],
        ]);

        await waitFor(() => {
            const saves = vi
                .mocked(invoke)
                .mock.calls.filter(([cmd]) => cmd === 'save_editor_preferences');
            const saved = saves.at(-1)?.[1] as
                {preferences: {tabs: Array<{id: string; pinned?: boolean}>}} | undefined;
            expect(saved?.preferences.tabs.map((t) => [t.id, t.pinned])).toEqual([
                ['sessions', true],
                ['scratch', undefined],
            ]);
        });
    });
});

describe('EditorProvider connection switching (#292)', () => {
    const storage: Record<
        string,
        {tabs: Record<string, unknown>[]; active_tab_id: string | null} | null
    > = {};

    beforeEach(() => {
        vi.resetAllMocks();
        for (const key of Object.keys(storage)) delete storage[key];
        vi.mocked(invoke).mockImplementation((cmd: string, args?: {connectionId?: string}) => {
            if (cmd === 'load_editor_preferences') {
                return Promise.resolve(
                    args?.connectionId ? (storage[args.connectionId] ?? null) : null,
                );
            }
            if (cmd === 'save_editor_preferences') {
                return Promise.resolve(undefined);
            }
            return Promise.resolve(null);
        });
    });

    it('keeps query results when switching away and back to a connection', async () => {
        storage['conn-1'] = {
            tabs: [
                {
                    id: 'tab-1',
                    title: 'Console',
                    type: 'console',
                    query: 'select * from users',
                    page: 1,
                    activeTable: null,
                    pkColumns: null,
                    connectionId: 'conn-1',
                },
            ],
            active_tab_id: 'tab-1',
        };

        const conn = {current: 'conn-1'};
        const client = new TabularisClient(new TauriTransport());
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(
                TabularisClientProvider,
                {client},
                React.createElement(
                    DatabaseContext.Provider,
                    {
                        value: {
                            activeConnectionId: conn.current,
                            activeDriver: 'mysql',
                            activeTable: null,
                            activeConnectionName: 'Test Connection',
                            activeDatabaseName: 'testdb',
                            tables: [],
                            isLoadingTables: false,
                            connect: vi.fn(),
                            disconnect: vi.fn(),
                            setActiveTable: vi.fn(),
                            refreshTables: vi.fn(),
                        },
                    },
                    React.createElement(EditorProvider, null, children),
                ),
            );

        const {result, rerender} = renderHook(() => useEditor(), {wrapper});

        // Storage load brings in conn-1's tab (result-stripped, as persisted).
        await waitFor(() => expect(result.current.tabs).toHaveLength(1));
        expect(result.current.tabs[0].id).toBe('tab-1');
        const schedule = result.current.getAutoRefreshSchedule('tab-1');
        schedule.configure(30000);
        schedule.complete();
        const deadline = schedule.getSnapshot().nextDueAt;

        // Running the query fills in the live result.
        const liveResult = {
            columns: ['id'],
            rows: [[1]],
            affected_rows: 0,
        };
        act(() => {
            result.current.updateTab('tab-1', {result: liveResult});
        });
        expect(result.current.tabs[0].result).toBe(liveResult);

        // Switch to another connection; its initial tab gets created.
        conn.current = 'conn-2';
        rerender();
        await waitFor(() =>
            expect(result.current.tabs.some((t) => t.connectionId === 'conn-2')).toBe(true),
        );

        // Switching back must not reload conn-1's result-stripped storage copy.
        conn.current = 'conn-1';
        rerender();

        const tab1 = result.current.tabs.find((t) => t.id === 'tab-1');
        expect(tab1?.query).toBe('select * from users');
        expect(tab1?.result).toBe(liveResult);
        expect(result.current.getAutoRefreshSchedule('tab-1')).toBe(schedule);
        expect(schedule.getSnapshot().nextDueAt).toBe(deadline);
        act(() => {
            result.current.closeTab('tab-1');
        });
        expect(result.current.getAutoRefreshSchedule('tab-1')).not.toBe(schedule);

        // The storage loader never ran for conn-1 a second time.
        const conn1Loads = vi
            .mocked(invoke)
            .mock.calls.filter(
                ([cmd, args]) =>
                    cmd === 'load_editor_preferences' &&
                    (args as {connectionId?: string})?.connectionId === 'conn-1',
            );
        expect(conn1Loads).toHaveLength(1);
    });
});

describe('EditorProvider reopen closed tab across connections (#866)', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.mocked(invoke).mockImplementation((cmd: string) => {
            if (cmd === 'save_editor_preferences') {
                return Promise.resolve(undefined);
            }
            return Promise.resolve(null);
        });
    });

    it('keeps the closed-tab stack per connection', async () => {
        const conn = {current: 'conn-1'};
        const client = new TabularisClient(new TauriTransport());
        const wrapper = ({children}: {children: React.ReactNode}) =>
            React.createElement(
                DatabaseContext.Provider,
                {
                    value: {
                        activeConnectionId: conn.current,
                        activeDriver: 'mysql',
                        activeTable: null,
                        activeConnectionName: 'Test Connection',
                        activeDatabaseName: 'testdb',
                        tables: [],
                        isLoadingTables: false,
                        connect: vi.fn(),
                        disconnect: vi.fn(),
                        setActiveTable: vi.fn(),
                        refreshTables: vi.fn(),
                    },
                },
                React.createElement(
                    TabularisClientProvider,
                    {client},
                    React.createElement(EditorProvider, null, children),
                ),
            );

        const {result, rerender} = renderHook(() => useEditor(), {wrapper});

        await waitFor(() => expect(result.current.tabs).toHaveLength(1));
        const closedId = result.current.tabs[0].id;

        act(() => {
            result.current.closeTab(closedId);
        });
        expect(result.current.canReopenClosedTab).toBe(true);

        // On another connection there is nothing to reopen.
        conn.current = 'conn-2';
        rerender();
        await waitFor(() =>
            expect(result.current.tabs.some((t) => t.connectionId === 'conn-2')).toBe(true),
        );
        expect(result.current.canReopenClosedTab).toBe(false);
        act(() => {
            expect(result.current.reopenClosedTab()).toBeNull();
        });

        // Back on conn-1 the closed tab is still restorable.
        conn.current = 'conn-1';
        rerender();
        expect(result.current.canReopenClosedTab).toBe(true);
        let restoredId: string | null = null;
        act(() => {
            restoredId = result.current.reopenClosedTab();
        });
        expect(restoredId).toBe(closedId);
        expect(result.current.activeTabId).toBe(closedId);
    });
});
