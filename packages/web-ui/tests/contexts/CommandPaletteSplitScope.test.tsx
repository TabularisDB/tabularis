import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {CommandPaletteScopeBridge} from '@/components/layout/CommandPaletteScopeBridge';
import {CommandPaletteProvider} from '@/contexts/CommandPaletteProvider';
import {DatabaseContext} from '@/contexts/DatabaseContext';
import type {DatabaseContextType} from '@/contexts/DatabaseContext';
import {EditorProvider} from '@/contexts/EditorProvider';
import {useCommandPaletteDispatch, useCommandPaletteState} from '@/hooks/useCommandPalette';
import {useActiveCommandPaletteScope} from '@/hooks/useCommandPaletteScope';
import {useCommandPaletteActionItems} from '@/hooks/useCommandPaletteActionItems';
import {useEditor} from '@/hooks/useEditor';
import type {CommandRuntime, CommandScope} from '@/types/commands';
import type {Tab} from '@/types/editor';
import {ROOT_COMMAND_SCOPE_ID} from '@/utils/commandScopeStore';
import {createEditorNavigationIntent} from '@/utils/editorNavigation';

vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({shortcuts: [], overrides: {}, isMac: true}),
}));

const invokeMock = vi.fn();
const clientMock = vi.hoisted(() => ({
    call: vi.fn(),
    subscribe: () => Promise.resolve(() => undefined),
}));

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (command: string, args?: {connectionId?: string}) => invokeMock(command, args),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => clientMock,
}));

const layoutState = {
    splitView: {
        connectionIds: ['connection-a', 'connection-b'],
        mode: 'vertical' as const,
    },
    isSplitVisible: true,
    explorerConnectionId: 'connection-b',
};

vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => layoutState,
}));

function createTableTab(connectionId: string, tableName: string, schema: string): Tab {
    return {
        id: `${connectionId}-table`,
        title: tableName,
        type: 'table',
        query: '',
        result: null,
        error: '',
        executionTime: null,
        page: 1,
        activeTable: tableName,
        pkColumns: null,
        connectionId,
        schema,
    };
}

function createDatabaseValue(
    connectionId: string,
    driver: string,
    schema: string,
    overrides: Partial<DatabaseContextType> = {},
): DatabaseContextType {
    return {
        activeConnectionId: connectionId,
        activeDriver: driver,
        activeSchema: schema,
        connections: [],
        openConnectionIds: [],
        switchConnection: vi.fn(),
        ...overrides,
    } as DatabaseContextType;
}

function Panel({
    connectionId,
    driver,
    openEditor,
    getEditorCommands,
    getResultCommands,
    databaseOverrides,
    schema,
    scopeId = connectionId,
}: {
    connectionId: string;
    driver: string;
    openEditor?: CommandRuntime['openEditor'];
    getEditorCommands?: CommandScope['getEditorCommands'];
    getResultCommands?: CommandScope['getResultCommands'];
    databaseOverrides?: Partial<DatabaseContextType>;
    schema: string;
    scopeId?: string;
}) {
    return (
        <DatabaseContext.Provider
            value={createDatabaseValue(connectionId, driver, schema, databaseOverrides)}
        >
            <EditorProvider>
                <PanelScopeBridge
                    scopeId={scopeId}
                    openEditor={openEditor}
                    getEditorCommands={getEditorCommands}
                    getResultCommands={getResultCommands}
                />
                <PanelTabs connectionId={connectionId} />
            </EditorProvider>
        </DatabaseContext.Provider>
    );
}

/** Mirrors how Editor claims its scope: opening happens in this panel's tabs. */
function PanelScopeBridge({
    scopeId,
    openEditor,
    getEditorCommands,
    getResultCommands,
}: {
    scopeId: string;
    openEditor?: CommandRuntime['openEditor'];
    getEditorCommands?: CommandScope['getEditorCommands'];
    getResultCommands?: CommandScope['getResultCommands'];
}) {
    const {addTab} = useEditor();

    return (
        <CommandPaletteScopeBridge
            scopeId={scopeId}
            getEditorCommands={getEditorCommands}
            getResultCommands={getResultCommands}
            openEditor={
                openEditor ??
                ((request) => {
                    addTab(createEditorNavigationIntent(request, 'New console').addTabInput);
                })
            }
        />
    );
}

function PanelTabs({connectionId}: {connectionId: string}) {
    const {tabs} = useEditor();
    return (
        <output data-testid={`${connectionId}-tabs`}>
            {JSON.stringify(
                tabs.map((tab) => ({
                    query: tab.query,
                    title: tab.title,
                    type: tab.type,
                })),
            )}
        </output>
    );
}

function PaletteHarness() {
    const {openPalette} = useCommandPaletteDispatch();
    const {activePalette} = useCommandPaletteState();
    return (
        <>
            <button type="button" onClick={() => openPalette('actions')}>
                Open actions
            </button>
            {activePalette === 'actions' && <ActiveTableCommand />}
        </>
    );
}

function ActiveTableCommand() {
    const items = useCommandPaletteActionItems();
    const command = items.find((item) => item.id === 'table.open-in-console');
    const resultCommand = items.find((item) => item.id === 'result.copy-selected-cells');
    const editorCommand = items.find((item) => item.id === 'editor.run');
    const connectionCommand = items.find((item) => item.id.startsWith('connection.switch:'));

    if (!command && !resultCommand && !editorCommand && !connectionCommand) {
        return <div>No contextual command</div>;
    }

    return (
        <>
            {command && (
                <>
                    <output data-testid="active-table">{command.description}</output>
                    <button type="button" onClick={() => void command.primaryAction.execute()}>
                        Execute table command
                    </button>
                </>
            )}
            {resultCommand && (
                <button type="button" onClick={() => void resultCommand.primaryAction.execute()}>
                    Execute result command
                </button>
            )}
            {editorCommand && (
                <button type="button" onClick={() => void editorCommand.primaryAction.execute()}>
                    Execute editor command
                </button>
            )}
            {connectionCommand && (
                <button
                    type="button"
                    onClick={() => void connectionCommand.primaryAction.execute()}
                >
                    Execute connection command
                </button>
            )}
        </>
    );
}

function ObjectPaletteHarness() {
    const {openPalette} = useCommandPaletteDispatch();
    const {activePalette} = useCommandPaletteState();

    return (
        <>
            <button type="button" onClick={() => openPalette('objects')}>
                Open objects
            </button>
            <output data-testid="active-palette">{activePalette}</output>
        </>
    );
}

function ActiveScopeEditorHarness() {
    const scope = useActiveCommandPaletteScope();

    return (
        <button
            type="button"
            onClick={() =>
                scope?.runtime.openEditor({
                    kind: 'console',
                    initialQuery: 'SELECT 1',
                    targetConnectionId: scope.connectionId ?? '',
                })
            }
        >
            Open in active editor
        </button>
    );
}

describe('CommandPaletteProvider split-view scope', () => {
    beforeEach(() => {
        clientMock.call.mockReset();
        clientMock.call.mockImplementation((command: string, request: unknown) =>
            invokeMock(command, request),
        );
    });

    it('should resolve and execute commands through the active panel EditorProvider', async () => {
        invokeMock.mockImplementation((command: string, args?: {connectionId?: string}) => {
            if (command === 'load_editor_preferences') {
                const connectionId = args?.connectionId;
                const isConnectionA = connectionId === 'connection-a';
                const tab = createTableTab(
                    connectionId ?? '',
                    isConnectionA ? 'table_a' : 'table_b',
                    isConnectionA ? 'schema_a' : 'schema_b',
                );
                return Promise.resolve({
                    tabs: [tab],
                    active_tab_id: tab.id,
                });
            }
            return Promise.resolve(null);
        });

        render(
            <MemoryRouter initialEntries={['/editor']}>
                <CommandPaletteProvider>
                    <Panel connectionId="connection-a" driver="mysql" schema="schema_a" />
                    <Panel connectionId="connection-b" driver="postgres" schema="schema_b" />
                    <PaletteHarness />
                </CommandPaletteProvider>
            </MemoryRouter>,
        );

        await waitFor(() =>
            expect(screen.getByTestId('connection-b-tabs')).toHaveTextContent('table_b'),
        );

        act(() => {
            fireEvent.click(screen.getByRole('button', {name: 'Open actions'}));
        });

        expect(await screen.findByTestId('active-table')).toHaveTextContent('table_b');

        fireEvent.click(screen.getByRole('button', {name: 'Execute table command'}));

        await waitFor(() =>
            expect(screen.getByTestId('connection-b-tabs')).toHaveTextContent(
                'SELECT * FROM \\"schema_b\\".\\"table_b\\"',
            ),
        );
        expect(screen.getByTestId('connection-a-tabs')).not.toHaveTextContent('SELECT * FROM');
    });

    it('should use the root scope when the current route hides split panes', async () => {
        invokeMock.mockImplementation((command: string, args?: {connectionId?: string}) => {
            if (command !== 'load_editor_preferences') {
                return Promise.resolve(null);
            }
            const connectionId = args?.connectionId ?? '';
            const tab = createTableTab(
                connectionId,
                connectionId === 'connection-root' ? 'root_table' : 'panel_table',
                'public',
            );
            return Promise.resolve({
                tabs: [tab],
                active_tab_id: tab.id,
            });
        });

        render(
            <MemoryRouter initialEntries={['/settings']}>
                <CommandPaletteProvider>
                    <Panel
                        connectionId="connection-root"
                        driver="postgres"
                        schema="public"
                        scopeId={ROOT_COMMAND_SCOPE_ID}
                    />
                    <ObjectPaletteHarness />
                </CommandPaletteProvider>
            </MemoryRouter>,
        );

        await waitFor(() =>
            expect(screen.getByTestId('connection-root-tabs')).toHaveTextContent('root_table'),
        );

        fireEvent.click(screen.getByRole('button', {name: 'Open objects'}));

        expect(screen.getByTestId('active-palette')).toHaveTextContent('objects');
    });

    it('should not fall back to the root scope when the active split scope is missing', async () => {
        invokeMock.mockImplementation((command: string, args?: {connectionId?: string}) => {
            if (command !== 'load_editor_preferences') {
                return Promise.resolve(null);
            }
            const connectionId = args?.connectionId ?? '';
            const tab = createTableTab(connectionId, 'root_table', 'public');
            return Promise.resolve({
                tabs: [tab],
                active_tab_id: tab.id,
            });
        });

        render(
            <MemoryRouter initialEntries={['/editor']}>
                <CommandPaletteProvider>
                    <Panel
                        connectionId="connection-root"
                        driver="postgres"
                        schema="public"
                        scopeId={ROOT_COMMAND_SCOPE_ID}
                    />
                    <ObjectPaletteHarness />
                </CommandPaletteProvider>
            </MemoryRouter>,
        );

        await waitFor(() =>
            expect(screen.getByTestId('connection-root-tabs')).toHaveTextContent('root_table'),
        );

        fireEvent.click(screen.getByRole('button', {name: 'Open objects'}));

        expect(screen.getByTestId('active-palette')).toBeEmptyDOMElement();
    });

    it('should execute editor navigation through the active split panel runtime', () => {
        const openInPanelA = vi.fn();
        const openInPanelB = vi.fn();

        render(
            <MemoryRouter initialEntries={['/editor']}>
                <CommandPaletteProvider>
                    <Panel
                        connectionId="connection-a"
                        driver="mysql"
                        openEditor={openInPanelA}
                        schema="schema_a"
                    />
                    <Panel
                        connectionId="connection-b"
                        driver="postgres"
                        openEditor={openInPanelB}
                        schema="schema_b"
                    />
                    <ActiveScopeEditorHarness />
                </CommandPaletteProvider>
            </MemoryRouter>,
        );

        fireEvent.click(screen.getByRole('button', {name: 'Open in active editor'}));

        expect(openInPanelB).toHaveBeenCalledWith({
            kind: 'console',
            initialQuery: 'SELECT 1',
            targetConnectionId: 'connection-b',
        });
        expect(openInPanelA).not.toHaveBeenCalled();
    });

    it('should execute result actions from the active split panel only', () => {
        const copyFromPanelA = vi.fn();
        const copyFromPanelB = vi.fn();

        render(
            <MemoryRouter initialEntries={['/editor']}>
                <CommandPaletteProvider>
                    <Panel
                        connectionId="connection-a"
                        driver="mysql"
                        schema="schema_a"
                        getResultCommands={() => ({
                            copySelectedCells: {count: 1, execute: copyFromPanelA},
                        })}
                    />
                    <Panel
                        connectionId="connection-b"
                        driver="postgres"
                        schema="schema_b"
                        getResultCommands={() => ({
                            copySelectedCells: {count: 2, execute: copyFromPanelB},
                        })}
                    />
                    <PaletteHarness />
                </CommandPaletteProvider>
            </MemoryRouter>,
        );

        fireEvent.click(screen.getByRole('button', {name: 'Open actions'}));
        fireEvent.click(screen.getByRole('button', {name: 'Execute result command'}));

        expect(copyFromPanelB).toHaveBeenCalledOnce();
        expect(copyFromPanelA).not.toHaveBeenCalled();
    });

    it('should execute editor actions from the active split panel only', () => {
        const runFromPanelA = vi.fn();
        const runFromPanelB = vi.fn();

        render(
            <MemoryRouter initialEntries={['/editor']}>
                <CommandPaletteProvider>
                    <Panel
                        connectionId="connection-a"
                        driver="mysql"
                        schema="schema_a"
                        getEditorCommands={() => ({
                            run: {label: 'Run A', execute: runFromPanelA},
                        })}
                    />
                    <Panel
                        connectionId="connection-b"
                        driver="postgres"
                        schema="schema_b"
                        getEditorCommands={() => ({
                            run: {label: 'Run B', execute: runFromPanelB},
                        })}
                    />
                    <PaletteHarness />
                </CommandPaletteProvider>
            </MemoryRouter>,
        );

        fireEvent.click(screen.getByRole('button', {name: 'Open actions'}));
        fireEvent.click(screen.getByRole('button', {name: 'Execute editor command'}));

        expect(runFromPanelB).toHaveBeenCalledOnce();
        expect(runFromPanelA).not.toHaveBeenCalled();
    });

    it('should switch connections through the active split panel only', () => {
        const switchFromPanelA = vi.fn();
        const switchFromPanelB = vi.fn();
        const connections = [
            {
                id: 'connection-a',
                name: 'Primary',
                params: {driver: 'mysql', database: 'app'},
            },
            {
                id: 'connection-b',
                name: 'Analytics',
                params: {driver: 'postgres', database: 'warehouse'},
            },
        ];

        render(
            <MemoryRouter initialEntries={['/editor']}>
                <CommandPaletteProvider>
                    <Panel
                        connectionId="connection-a"
                        driver="mysql"
                        schema="schema_a"
                        databaseOverrides={{
                            connections,
                            openConnectionIds: ['connection-a', 'connection-b'],
                            switchConnection: switchFromPanelA,
                        }}
                    />
                    <Panel
                        connectionId="connection-b"
                        driver="postgres"
                        schema="schema_b"
                        databaseOverrides={{
                            connections,
                            openConnectionIds: ['connection-a', 'connection-b'],
                            switchConnection: switchFromPanelB,
                        }}
                    />
                    <PaletteHarness />
                </CommandPaletteProvider>
            </MemoryRouter>,
        );

        fireEvent.click(screen.getByRole('button', {name: 'Open actions'}));
        fireEvent.click(screen.getByRole('button', {name: 'Execute connection command'}));

        expect(switchFromPanelB).toHaveBeenCalledWith('connection-a');
        expect(switchFromPanelA).not.toHaveBeenCalled();
    });
});
