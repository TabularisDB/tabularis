import {useCallback, useRef, useState} from 'react';
import {act, render, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {invoke} from '@tauri-apps/api/core';
import {Editor} from '@/pages/Editor';
import {EditorContext, type EditorContextType} from '@/contexts/EditorContext';
import {createAutoRefreshSchedule, type AutoRefreshSchedule} from '@/utils/autoRefresh';
import type {Tab} from '@/types/editor';

// Issue #1697: "Run statement and move to next" runs the statement under the
// cursor through the same guarded path as Run statement, then moves the cursor
// to the next statement. Drives the real handler with a fake Monaco editor.

type MountHandler = (editor: unknown, monaco: unknown) => void;
interface Position {
    lineNumber: number;
    column: number;
}

const mocks = vi.hoisted(() => ({
    noop: vi.fn(),
    guard: vi.fn().mockResolvedValue(true),
    showAlert: vi.fn(),
    showToast: vi.fn(),
    onMount: undefined as ((editor: unknown, monaco: unknown) => void) | undefined,
    onRunStatementAndAdvance: undefined as (() => void) | undefined,
    paramsModal: undefined as
        | {isOpen: boolean; onClose: () => void; onSubmit: (values: Record<string, string>) => void}
        | undefined,
    location: {state: null, pathname: '/editor', key: 'test'},
    settings: {resultPageSize: 100, csvIncludeHeaders: true},
    capabilities: {schemas: true, sql_dialect: 'postgres', identifier_quote: '"'} as Record<
        string,
        unknown
    >,
    t: (key: string) => key,
}));
vi.mock('@/hooks/useTabularisClient', () => import('../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../support/tauriBackedHooks'));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: mocks.t})}));
vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('react-router-dom', () => ({
    useLocation: () => mocks.location,
    useNavigate: () => mocks.noop,
}));
vi.mock('@tauri-apps/api/event', () => ({
    listen: vi.fn().mockResolvedValue(() => {}),
    emit: vi.fn(),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: 'connection-1',
        activeDriver: 'postgres',
        activeSchema: 'public',
        activeCapabilities: mocks.capabilities,
        activeDatabaseName: 'testdb',
        activeConnectionName: 'Test',
        connections: [],
        tables: [],
        views: [],
        materializedViews: [],
        selectedDatabases: [],
    }),
}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: () => ({allDrivers: []})}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: mocks.settings})}));
vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => ({explorerConnectionId: null}),
}));
vi.mock('@/hooks/useSavedQueries', () => ({
    useSavedQueries: () => ({saveQuery: mocks.noop}),
}));
vi.mock('@/hooks/useQueryHistory', () => ({
    useQueryHistory: () => ({addEntry: mocks.noop}),
}));
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({matchesShortcut: mocks.noop, isMac: false}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.showAlert})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: mocks.showToast})}));
vi.mock('@/hooks/useProductionGuard', () => ({useProductionGuard: () => mocks.guard}));
vi.mock('@/hooks/useQueryGuards', () => ({
    useQueryGuards: () => ({guardQuery: mocks.guard, pending: null, resolve: mocks.noop}),
}));
vi.mock('@/hooks/useSqlAutocompleteRegistration', () => ({
    useSqlAutocompleteRegistration: () => {},
}));
vi.mock('@/components/modals/AiQueryModal', () => ({AiQueryModal: () => null}));
vi.mock('@/components/modals/AiExplainModal', () => ({AiExplainModal: () => null}));
vi.mock('@/components/modals/VisualExplainModal', () => ({VisualExplainModal: () => null}));
vi.mock('@/components/modals/NewRowModal', () => ({NewRowModal: () => null}));
vi.mock('@/components/modals/QuerySelectionModal', () => ({
    QuerySelectionModal: () => null,
}));
vi.mock('@/components/modals/ConfirmModal', () => ({ConfirmModal: () => null}));
vi.mock('@/components/modals/ExplainSelectionModal', () => ({
    ExplainSelectionModal: () => null,
}));
vi.mock('@/components/modals/TabSwitcherModal', () => ({TabSwitcherModal: () => null}));
vi.mock('@/components/modals/QueryModal', () => ({QueryModal: () => null}));
vi.mock('@/components/modals/QueryParamsModal', () => ({
    QueryParamsModal: (props: NonNullable<typeof mocks.paramsModal>) => {
        mocks.paramsModal = props;
        return null;
    },
}));
vi.mock('@/components/modals/ErrorModal', () => ({ErrorModal: () => null}));
vi.mock('@/components/modals/ExportProgressModal', () => ({
    ExportProgressModal: () => null,
}));
vi.mock('@/components/ui/AiDropdownButton', () => ({AiDropdownButton: () => null}));
vi.mock('@/components/ui/MultiResultPanel', () => ({MultiResultPanel: () => null}));
vi.mock('@/components/ui/VisualQueryBuilder', () => ({VisualQueryBuilder: () => null}));
vi.mock('@/components/ui/ContextMenu', () => ({ContextMenu: () => null}));
vi.mock('@/components/ui/SqlEditorWrapper', () => ({
    SqlEditorWrapper: ({
        onMount,
        onRunStatementAndAdvance,
    }: {
        onMount?: MountHandler;
        onRunStatementAndAdvance?: () => void;
    }) => {
        mocks.onMount = onMount;
        mocks.onRunStatementAndAdvance = onRunStatementAndAdvance;
        return null;
    },
}));
vi.mock('@/components/ui/DataGrid', () => ({DataGrid: () => null}));
vi.mock('@/components/ui/RelatedRecordsPanel', () => ({RelatedRecordsPanel: () => null}));
vi.mock('@/components/notebook/NotebookView', () => ({NotebookView: () => null}));
vi.mock('@/components/users/UserManagementView', () => ({UserManagementView: () => null}));
vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: () => null,
}));

const consoleTab: Tab = {
    id: 'console-1',
    connectionId: 'connection-1',
    title: 'console-1',
    type: 'console',
    query: '',
    result: null,
    error: '',
    executionTime: null,
    page: 1,
    activeTable: null,
    pkColumns: null,
    isEditorOpen: true,
};

function Harness({tab}: {tab: Partial<Tab>}) {
    const [tabs, setTabs] = useState([{...consoleTab, ...tab}]);
    const schedules = useRef(new Map<string, AutoRefreshSchedule>());
    const getAutoRefreshSchedule = useCallback((id: string) => {
        let schedule = schedules.current.get(id);
        if (!schedule) {
            schedule = createAutoRefreshSchedule();
            schedules.current.set(id, schedule);
        }
        return schedule;
    }, []);
    const updateTab = useCallback<EditorContextType['updateTab']>((id, partial) => {
        setTabs((tabs) =>
            tabs.map((tab) =>
                tab.id === id
                    ? {...tab, ...(typeof partial === 'function' ? partial(tab) : partial)}
                    : tab,
            ),
        );
    }, []);
    const value = {
        tabs,
        activeTabId: consoleTab.id,
        activeTab: tabs[0],
        getAutoRefreshSchedule,
        updateTab,
        setActiveTabId: mocks.noop,
        addTab: mocks.noop,
        openNotebook: mocks.noop,
        closeTab: mocks.noop,
        closeAllTabs: mocks.noop,
        closeOtherTabs: mocks.noop,
        closeTabsToLeft: mocks.noop,
        closeTabsToRight: mocks.noop,
        reorderTab: mocks.noop,
        updateResultEntry: mocks.noop,
        getSchema: mocks.noop,
        reopenClosedTab: mocks.noop,
        canReopenClosedTab: false,
    } as EditorContextType;
    return (
        <EditorContext.Provider value={value}>
            <Editor />
        </EditorContext.Provider>
    );
}

/** Converts between Monaco-style 1-based positions and string offsets in `sql`. */
function textModel(sql: string) {
    const lineStarts = [0];
    for (let i = 0; i < sql.length; i++) if (sql[i] === '\n') lineStarts.push(i + 1);
    return {
        getValue: () => sql,
        getValueInRange: () => '',
        getOffsetAt: ({lineNumber, column}: Position) => lineStarts[lineNumber - 1] + column - 1,
        getPositionAt: (offset: number): Position => {
            let line = lineStarts.length - 1;
            while (lineStarts[line] > offset) line--;
            return {lineNumber: line + 1, column: offset - lineStarts[line] + 1};
        },
    };
}

/** Renders the Editor and mounts a fake Monaco editor holding `sql`, cursor at `cursor`. */
function mountEditor(sql: string, cursor: Position, tab: Partial<Tab> = {}) {
    render(<Harness tab={tab} />);
    const model = textModel(sql);
    let position = cursor;
    const editor = {
        focus: vi.fn(),
        addAction: vi.fn(),
        createContextKey: () => ({set: vi.fn()}),
        onDidDispose: vi.fn(),
        getSelection: () => null,
        getModel: () => model,
        getValue: () => sql,
        getPosition: () => position,
        setPosition: vi.fn((next: Position) => {
            position = next;
        }),
        revealPositionInCenterIfOutsideViewport: vi.fn(),
    };
    expect(mocks.onMount).toBeDefined();
    act(() => mocks.onMount?.(editor, {}));
    expect(mocks.onRunStatementAndAdvance).toBeDefined();
    return editor;
}

function executedQueries() {
    return vi
        .mocked(invoke)
        .mock.calls.filter(([command]) => command === 'execute_query')
        .map(([, args]) => (args as {query: string}).query);
}

describe('Run statement and move to next', () => {
    const sql = 'SELECT 1;\n-- the next one\nSELECT 2;\nSELECT 3';

    beforeEach(() => {
        mocks.onMount = undefined;
        mocks.onRunStatementAndAdvance = undefined;
        mocks.paramsModal = undefined;
        mocks.guard.mockClear();
        vi.mocked(invoke).mockReset();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'execute_query'
                ? Promise.resolve({columns: ['n'], rows: [[1]], affected_rows: 0})
                : Promise.resolve([]),
        );
    });
    afterEach(() => vi.restoreAllMocks());

    it('runs the statement under the cursor through the guard, then moves to the next one', async () => {
        const editor = mountEditor(sql, {lineNumber: 1, column: 4});

        await act(async () => {
            mocks.onRunStatementAndAdvance?.();
        });

        await waitFor(() => expect(executedQueries()).toHaveLength(1));
        expect(executedQueries()[0]).toContain('SELECT 1');
        expect(executedQueries()[0]).not.toContain('SELECT 2');
        expect(mocks.guard).toHaveBeenCalled();
        // Line 3 is "SELECT 2;": the comment on line 2 is skipped.
        const next = {lineNumber: 3, column: 1};
        expect(editor.setPosition).toHaveBeenCalledWith(next);
        expect(editor.revealPositionInCenterIfOutsideViewport).toHaveBeenCalledWith(next);
    });

    it('runs the last statement and leaves the cursor where it is', async () => {
        const editor = mountEditor(sql, {lineNumber: 4, column: 3});

        await act(async () => {
            mocks.onRunStatementAndAdvance?.();
        });

        await waitFor(() => expect(executedQueries()).toHaveLength(1));
        expect(executedQueries()[0]).toContain('SELECT 3');
        expect(editor.setPosition).not.toHaveBeenCalled();
        expect(editor.revealPositionInCenterIfOutsideViewport).not.toHaveBeenCalled();
    });

    it('ignores a second press while the previous statement is still running', async () => {
        // The first statement never returns, so the tab stays loading.
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'execute_query' ? new Promise(() => {}) : Promise.resolve([]),
        );
        const editor = mountEditor(sql, {lineNumber: 1, column: 4});

        await act(async () => {
            mocks.onRunStatementAndAdvance?.();
        });
        await waitFor(() => expect(executedQueries()).toHaveLength(1));

        await act(async () => {
            mocks.onRunStatementAndAdvance?.();
        });

        expect(executedQueries()).toHaveLength(1);
        expect(executedQueries()[0]).toContain('SELECT 1');
        expect(editor.setPosition).toHaveBeenCalledOnce();
    });

    describe('when the first statement needs confirmation', () => {
        const dangerousSql = 'DELETE FROM users;\nSELECT 2';

        /** Presses the shortcut and leaves the confirmation open; returns how to answer it. */
        async function pressAndAwaitConfirmation() {
            let answer!: (confirmed: boolean) => void;
            mocks.guard.mockReturnValueOnce(
                new Promise<boolean>((resolve) => {
                    answer = resolve;
                }),
            );
            const editor = mountEditor(dangerousSql, {lineNumber: 1, column: 4});
            await act(async () => {
                mocks.onRunStatementAndAdvance?.();
            });
            expect(mocks.guard).toHaveBeenCalledWith(['DELETE FROM users']);
            expect(editor.setPosition).not.toHaveBeenCalled();
            return {editor, answer};
        }

        it('runs nothing and keeps the cursor in place when it is cancelled', async () => {
            const {editor, answer} = await pressAndAwaitConfirmation();

            await act(async () => answer(false));

            expect(executedQueries()).toHaveLength(0);
            expect(editor.setPosition).not.toHaveBeenCalled();
            expect(editor.revealPositionInCenterIfOutsideViewport).not.toHaveBeenCalled();
        });

        it('ignores a second press while the confirmation is open', async () => {
            const {answer} = await pressAndAwaitConfirmation();

            await act(async () => {
                mocks.onRunStatementAndAdvance?.();
            });
            expect(mocks.guard).toHaveBeenCalledOnce();

            await act(async () => answer(true));
            expect(executedQueries()).toEqual(['DELETE FROM users']);
        });

        it('keeps the cursor in place when the text changed while it was open', async () => {
            const {editor, answer} = await pressAndAwaitConfirmation();
            vi.spyOn(editor.getModel(), 'getValue').mockReturnValue(`-- edited\n${dangerousSql}`);

            await act(async () => answer(true));

            expect(executedQueries()).toEqual(['DELETE FROM users']);
            expect(editor.setPosition).not.toHaveBeenCalled();
        });

        it('runs it and moves on once it is confirmed', async () => {
            const {editor, answer} = await pressAndAwaitConfirmation();

            await act(async () => answer(true));

            expect(executedQueries()).toEqual(['DELETE FROM users']);
            expect(editor.setPosition).toHaveBeenCalledExactlyOnceWith({lineNumber: 2, column: 1});
        });
    });

    it('moves on only after missing query parameters are submitted', async () => {
        const editor = mountEditor('SELECT :id;\nSELECT 2', {lineNumber: 1, column: 4});

        await act(async () => {
            mocks.onRunStatementAndAdvance?.();
        });
        expect(mocks.paramsModal?.isOpen).toBe(true);
        await act(async () => mocks.paramsModal?.onClose());
        expect(executedQueries()).toHaveLength(0);
        expect(editor.setPosition).not.toHaveBeenCalled();

        await act(async () => {
            mocks.onRunStatementAndAdvance?.();
        });
        await act(async () => mocks.paramsModal?.onSubmit({id: '1'}));
        expect(executedQueries()).toEqual(['SELECT 1']);
        expect(editor.setPosition).toHaveBeenCalledExactlyOnceWith({lineNumber: 2, column: 1});
    });

    it('ignores further presses until a run resumed from the parameters dialog is accepted', async () => {
        const press = () =>
            act(async () => {
                mocks.onRunStatementAndAdvance?.();
            });
        const editor = mountEditor('DELETE FROM users WHERE id = :id;\nSELECT 2', {
            lineNumber: 1,
            column: 4,
        });

        await press();
        expect(mocks.paramsModal?.isOpen).toBe(true);
        await press();
        expect(mocks.guard).toHaveBeenCalledOnce();

        // The resumed run asks for confirmation again.
        let answer!: (confirmed: boolean) => void;
        mocks.guard.mockReturnValueOnce(
            new Promise<boolean>((resolve) => {
                answer = resolve;
            }),
        );
        await act(async () => mocks.paramsModal?.onSubmit({id: '1'}));
        await press();
        expect(mocks.guard).toHaveBeenCalledTimes(2);

        await act(async () => answer(true));
        expect(executedQueries()).toEqual(['DELETE FROM users WHERE id = 1']);
        expect(editor.setPosition).toHaveBeenCalledExactlyOnceWith({lineNumber: 2, column: 1});
    });

    it('does nothing on a read-only tab, as in the command palette', async () => {
        const editor = mountEditor(sql, {lineNumber: 1, column: 4}, {readOnly: true});

        await act(async () => {
            mocks.onRunStatementAndAdvance?.();
        });

        expect(mocks.guard).not.toHaveBeenCalled();
        expect(executedQueries()).toHaveLength(0);
        expect(editor.setPosition).not.toHaveBeenCalled();
    });

    it('asks the backend for the transaction state after a failed Manual commit run', async () => {
        mocks.capabilities = {...mocks.capabilities, manual_commit: true};
        // A web request past its deadline: the run may still open the transaction.
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'execute_query'
                ? Promise.reject(new Error('Request timed out'))
                : Promise.resolve([]),
        );
        mountEditor(sql, {lineNumber: 1, column: 4}, {transactionMode: 'manual'});

        await act(async () => {
            mocks.onRunStatementAndAdvance?.();
        });

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('get_open_transactions', {
                connectionId: 'connection-1',
            }),
        );
        delete mocks.capabilities.manual_commit;
    });
});
