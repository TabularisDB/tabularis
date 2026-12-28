import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {MemoryRouter} from 'react-router-dom';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {
    CommandPaletteDispatchContext,
    CommandPaletteStateContext,
} from '@/contexts/CommandPaletteContext';
import type {
    CommandPaletteDispatchContextType,
    CommandPaletteStateContextType,
} from '@/contexts/CommandPaletteContext';
import {CommandPaletteModal} from '@/components/modals/CommandPaletteModal';
import type {CommandScope} from '@/types/commands';
import {getShortcutFocusContext} from '@/utils/keyboardEvents';
import {MAX_VISIBLE_PALETTE_RESULTS} from '@/utils/paletteItems';
import shortcutDefs from '@/config/shortcuts.json';
import {mergeShortcuts, type ShortcutDef, type UserOverrides} from '@/utils/keybindings';

const keybindingsState = {
    shortcuts: mergeShortcuts(shortcutDefs as ShortcutDef[], {}, true),
    overrides: {} as UserOverrides,
    isMac: true,
};
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => keybindingsState,
}));

const navigateMock = vi.fn();
const openEditorMock = vi.fn();
const invokeMock = vi.fn();
const showAlertMock = vi.fn();
const setActiveTableMock = vi.fn();
const loadSchemaDataMock = vi.fn();
const databaseState = {activeConnectionId: 'connection-1'};
const connectionData = {
    driver: 'postgres',
    capabilities: {},
    tables: [{name: 'users'}],
    views: [] as Array<{name: string}>,
    routines: [] as Array<{name: string; routine_type: string}>,
    triggers: [] as Array<{
        name: string;
        table_name: string;
        event: string;
        timing: string;
    }>,
    schemas: [] as string[],
    selectedSchemas: [] as string[],
    schemaDataMap: {},
    databaseDataMap: {},
    activeSchema: 'public',
};

vi.mock('@tauri-apps/api/core', () => ({
    invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: showAlertMock}),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({
        call: (command: string, request: unknown) => invokeMock(command, request),
    }),
}));

const commandScopeState: CommandScope = {
    connectionId: 'connection-1',
    driver: 'postgres',
    table: {
        connectionId: 'connection-1',
        tableName: 'users',
        schema: 'public',
    },
    runtime: {
        navigate: navigateMock,
        openEditor: openEditorMock,
    },
};
vi.mock('@/hooks/useCommandPaletteScope', () => ({
    useActiveCommandPaletteScope: () => commandScopeState,
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: databaseState.activeConnectionId,
        connectionDataMap: {
            'connection-1': connectionData,
        },
        connections: [
            {
                id: 'connection-1',
                params: {database: 'app', driver: 'postgres'},
            },
        ],
        loadDatabaseData: vi.fn(),
        loadSchemaData: loadSchemaDataMock,
        setActiveTable: setActiveTableMock,
    }),
}));

vi.mock('@/components/modals/GenerateSQLModal', () => ({
    GenerateSQLModal: ({
        target,
        openEditor,
    }: {
        target: {
            connectionId: string;
            tableName: string;
            schema?: string;
        };
        openEditor?: (request: unknown) => void;
    }) => (
        <div>
            Generate SQL for {target.connectionId}/{target.schema}/{target.tableName}
            <button
                type="button"
                onClick={() =>
                    openEditor?.({
                        kind: 'console',
                        initialQuery: 'SELECT 1',
                        targetConnectionId: target.connectionId,
                    })
                }
            >
                run in console
            </button>
        </div>
    ),
}));

vi.mock('@/components/modals/SchemaModal', () => ({
    SchemaModal: ({
        target,
    }: {
        target: {
            connectionId: string;
            tableName: string;
            schema?: string;
        };
    }) => (
        <div>
            Inspect {target.connectionId}/{target.schema}/{target.tableName}
        </div>
    ),
}));

function renderPalette(
    overrides: {
        dispatch?: Partial<CommandPaletteDispatchContextType>;
        state?: Partial<CommandPaletteStateContextType>;
    } = {},
) {
    const closePalette = vi.fn();
    const stateValue: CommandPaletteStateContextType = {
        activePalette: 'actions',
        focusContext: null,
        ...overrides.state,
    };
    const dispatchValue: CommandPaletteDispatchContextType = {
        openPalette: vi.fn(),
        closePalette,
        ...overrides.dispatch,
    };

    const content = () => (
        <MemoryRouter>
            <CommandPaletteDispatchContext.Provider value={dispatchValue}>
                <CommandPaletteStateContext.Provider value={stateValue}>
                    <CommandPaletteModal />
                </CommandPaletteStateContext.Provider>
            </CommandPaletteDispatchContext.Provider>
        </MemoryRouter>
    );

    const view = render(content());
    return {closePalette, rerender: () => view.rerender(content())};
}

describe('CommandPaletteModal', () => {
    beforeEach(() => {
        commandScopeState.getEditorCommands = undefined;
        commandScopeState.getResultCommands = undefined;
        keybindingsState.overrides = {};
        keybindingsState.shortcuts = mergeShortcuts(shortcutDefs as ShortcutDef[], {}, true);
        navigateMock.mockReset();
        openEditorMock.mockReset();
        invokeMock.mockReset();
        showAlertMock.mockReset();
        setActiveTableMock.mockReset();
        loadSchemaDataMock.mockReset();
        databaseState.activeConnectionId = 'connection-1';
        connectionData.capabilities = {};
        connectionData.tables = [{name: 'users'}];
        connectionData.views = [];
        connectionData.routines = [];
        connectionData.triggers = [];
        connectionData.schemas = [];
        connectionData.selectedSchemas = [];
        connectionData.schemaDataMap = {};
    });

    it.each([true, false])('shows key hints only for Monaco focus (inMonaco=%s)', (inMonaco) => {
        commandScopeState.getEditorCommands = () => ({
            run: {label: 'Run statement', execute: vi.fn()},
            runAll: {label: 'Run all statements', execute: vi.fn()},
            renameAlias: {label: 'Rename alias', execute: vi.fn()},
        });
        const editor = document.createElement('div');
        editor.className = 'monaco-editor';
        const focusedElement = document.createElement(inMonaco ? 'textarea' : 'button');
        if (inMonaco) editor.append(focusedElement);
        renderPalette({
            state: {focusContext: getShortcutFocusContext(focusedElement)},
        });

        for (const title of ['Run statement', 'Run all statements']) {
            const row = screen.getByRole('option', {name: title});
            if (inMonaco) {
                expect(row.querySelector('kbd')).toHaveTextContent(/Enter/);
            } else {
                expect(row.querySelector('kbd')).toBeNull();
            }
        }
        // F2 is bound on the Monaco editor only.
        const rename = screen.getByRole('option', {name: 'Rename alias'});
        if (inMonaco) expect(rename.querySelector('kbd')).toHaveTextContent('F2');
        else expect(rename.querySelector('kbd')).toBeNull();
    });

    it.each(['input', 'button'])(
        'shows Copy cells hints only for non-editable focus (%s)',
        (tag) => {
            commandScopeState.getResultCommands = () => ({
                copySelectedCells: {count: 1, execute: vi.fn()},
            });
            renderPalette({
                state: {focusContext: getShortcutFocusContext(document.createElement(tag))},
            });
            const row = screen.getByRole('option', {name: 'dataGrid.copyCells'});
            if (tag === 'button') {
                expect(row.querySelector('kbd')).toHaveTextContent('⌘+C');
            } else {
                expect(row.querySelector('kbd')).toBeNull();
            }
        },
    );

    it('shows the user override in the command row', () => {
        keybindingsState.overrides = {
            open_settings: {
                mac: {metaKey: true, shiftKey: true, key: 's'},
                win: {ctrlKey: true, shiftKey: true, key: 's'},
            },
        };
        renderPalette();
        const row = screen.getByRole('option', {
            name: 'commandPalette.commands.openSettings',
        });
        expect(within(row).getByText('⌘+Shift+S').tagName).toBe('KBD');
    });

    it('omits the keycap when the shortcut definition is missing', () => {
        keybindingsState.shortcuts = keybindingsState.shortcuts.filter(
            (shortcut) => shortcut.id !== 'open_settings',
        );
        renderPalette();
        const row = screen.getByRole('option', {
            name: 'commandPalette.commands.openSettings',
        });
        expect(row.querySelector('kbd')).toBeNull();
    });

    it('updates the keycap when overrides change on rerender', () => {
        const {rerender} = renderPalette();
        const row = screen.getByRole('option', {
            name: 'commandPalette.commands.openSettings',
        });
        expect(within(row).getByText('⌘+,').tagName).toBe('KBD');

        keybindingsState.overrides = {
            open_settings: {
                mac: {metaKey: true, key: 'k'},
                win: {ctrlKey: true, key: 'k'},
            },
        };
        rerender();

        expect(within(row).getByText('⌘+K').tagName).toBe('KBD');
        expect(within(row).queryByText('⌘+,')).not.toBeInTheDocument();
    });

    it('should use the shared palette to filter action items', () => {
        renderPalette();

        const input = screen.getByRole('combobox', {
            name: 'commandPalette.searchLabel',
        });
        expect(input).toHaveFocus();
        expect(screen.getByText('commandPalette.commands.openSettings')).toBeInTheDocument();
        expect(screen.getByText('commandPalette.commands.openTableInConsole')).toBeInTheDocument();

        fireEvent.change(input, {target: {value: 'settings'}});

        expect(screen.getByText('commandPalette.commands.openSettings')).toBeInTheDocument();
        expect(
            screen.queryByText('commandPalette.commands.openTableInConsole'),
        ).not.toBeInTheDocument();
    });

    it('should combine commands and objects only after the unified query starts', () => {
        renderPalette({state: {activePalette: 'all'}});

        const input = screen.getByRole('combobox', {
            name: 'commandPalette.searchLabel',
        });
        expect(screen.getByText('commandPalette.commands.openSettings')).toBeInTheDocument();
        expect(screen.queryByRole('option', {name: 'users'})).not.toBeInTheDocument();

        fireEvent.change(input, {target: {value: 'users'}});

        expect(screen.getByRole('option', {name: 'users'})).toBeInTheDocument();
        expect(screen.queryByText('commandPalette.commands.openSettings')).not.toBeInTheDocument();
    });

    it('should defer unified object loading until the user types', async () => {
        connectionData.capabilities = {schemas: true};
        connectionData.tables = [];
        connectionData.schemas = ['public'];
        connectionData.selectedSchemas = ['public'];
        connectionData.schemaDataMap = {
            public: {
                tables: [],
                views: [],
                routines: [],
                triggers: [],
                isLoading: false,
                isLoaded: false,
            },
        };
        renderPalette({state: {activePalette: 'all'}});

        expect(loadSchemaDataMock).not.toHaveBeenCalled();

        fireEvent.change(screen.getByRole('combobox'), {
            target: {value: 'users'},
        });

        await waitFor(() =>
            expect(loadSchemaDataMock).toHaveBeenCalledWith('public', 'connection-1'),
        );
    });

    it('should execute action items through the shared pipeline', async () => {
        renderPalette();
        const input = screen.getByRole('combobox');

        fireEvent.change(input, {target: {value: 'openSettings'}});
        fireEvent.keyDown(input, {key: 'Enter'});

        await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/settings'));
    });

    it('should close with Escape', () => {
        const {closePalette} = renderPalette();

        fireEvent.keyDown(screen.getByRole('combobox'), {
            key: 'Escape',
        });

        expect(closePalette).toHaveBeenCalledTimes(1);
    });

    it('should keep Escape working after focus leaves the input', () => {
        const {closePalette} = renderPalette();
        const closeButton = screen.getByRole('button', {
            name: 'common.close',
        });
        closeButton.focus();

        fireEvent.keyDown(closeButton, {key: 'Escape'});

        expect(closePalette).toHaveBeenCalledTimes(1);
    });

    it('should keep arrow navigation working after focus leaves the input', () => {
        renderPalette();
        const closeButton = screen.getByRole('button', {
            name: 'common.close',
        });
        closeButton.focus();

        fireEvent.keyDown(closeButton, {key: 'ArrowDown'});

        expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
    });

    it('should not hand the selection to whatever the cursor rests on', () => {
        renderPalette();
        const options = screen.getAllByRole('option');

        // Opening the palette under a resting cursor fires enter on its own.
        fireEvent.mouseEnter(options[1]);

        expect(options[0]).toHaveAttribute('aria-selected', 'true');

        fireEvent.mouseMove(options[1]);

        expect(options[1]).toHaveAttribute('aria-selected', 'true');
    });

    it('should keep keyboard focus inside the dialog', () => {
        renderPalette();
        const input = screen.getByRole('combobox');
        const closeButton = screen.getByRole('button', {
            name: 'common.close',
        });
        closeButton.focus();

        fireEvent.keyDown(closeButton, {key: 'Tab'});

        expect(input).toHaveFocus();
    });

    it('should keep grouped quick actions out of the listbox accessibility tree', () => {
        connectionData.capabilities = {schemas: true};
        connectionData.tables = [];
        connectionData.schemas = ['public'];
        connectionData.selectedSchemas = ['public'];
        connectionData.schemaDataMap = {
            public: {
                tables: [{name: 'users'}],
                views: [],
                routines: [],
                triggers: [],
                isLoading: false,
                isLoaded: true,
            },
        };
        renderPalette({state: {activePalette: 'objects'}});

        expect(screen.getByText('public')).toHaveAttribute('role', 'presentation');
        // Rows carry no buttons of their own; the actions live in one group below
        // the list, reachable by Tab.
        expect(screen.getByRole('option', {name: /users/i}).querySelector('button')).toBeNull();
        expect(within(screen.getByRole('listbox')).queryAllByRole('button')).toHaveLength(0);

        const actionGroup = screen.getByRole('group', {name: 'users'});
        expect(actionGroup).not.toBe(screen.getByRole('listbox'));
        expect(
            within(actionGroup).getByRole('button', {
                name: 'editor.quickNavigator.actions.generateSql',
            }),
        ).not.toHaveAttribute('tabindex', '-1');
    });

    it('should render the empty status outside the listbox', () => {
        connectionData.tables = [];
        renderPalette({state: {activePalette: 'objects'}});

        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('editor.quickNavigator.noResults');
        expect(status.closest('[role="listbox"]')).toBeNull();
    });

    it('should keep the palette open and show execution errors', async () => {
        navigateMock.mockRejectedValueOnce(new Error('Connection failed'));
        renderPalette();
        const input = screen.getByRole('combobox');

        fireEvent.change(input, {target: {value: 'openSettings'}});
        fireEvent.keyDown(input, {key: 'Enter'});

        expect(
            await screen.findByText('commandPalette.executionError: Connection failed'),
        ).toBeInTheDocument();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('should clear its busy state after successful execution', async () => {
        const {closePalette} = renderPalette();

        fireEvent.keyDown(screen.getByRole('combobox'), {key: 'Enter'});

        await waitFor(() => expect(closePalette).toHaveBeenCalledTimes(1));
        expect(screen.getByRole('dialog')).toHaveAttribute('aria-busy', 'false');
    });

    it('should open the inspect modal for the table in scope', async () => {
        renderPalette();
        const input = screen.getByRole('combobox');

        fireEvent.change(input, {
            target: {value: 'quickNavigator.actions.inspect'},
        });
        fireEvent.keyDown(input, {key: 'Enter'});

        expect(await screen.findByText('Inspect connection-1/public/users')).toBeInTheDocument();
    });

    it('should run generated SQL through the active scope runtime', async () => {
        renderPalette();
        const input = screen.getByRole('combobox');

        fireEvent.change(input, {
            target: {value: 'quickNavigator.actions.generateSql'},
        });
        fireEvent.keyDown(input, {key: 'Enter'});

        fireEvent.click(await screen.findByRole('button', {name: 'run in console'}));

        expect(openEditorMock).toHaveBeenCalledWith({
            kind: 'console',
            initialQuery: 'SELECT 1',
            targetConnectionId: 'connection-1',
        });
    });

    it('should list tables before routines when the query is empty', () => {
        connectionData.routines = [{name: 'st_union', routine_type: 'FUNCTION'}];
        connectionData.tables = [{name: 'users'}];
        renderPalette({state: {activePalette: 'objects'}});

        expect(
            screen.getAllByRole('option').map((option) => option.getAttribute('aria-label')),
        ).toEqual(['users', 'st_union']);
    });

    it('should move the selection back to the first row when the query changes', () => {
        connectionData.routines = [
            {name: 'st_union', routine_type: 'FUNCTION'},
            {name: 'st_buffer', routine_type: 'FUNCTION'},
        ];
        renderPalette({state: {activePalette: 'objects'}});
        const input = screen.getByRole('combobox');

        fireEvent.keyDown(input, {key: 'ArrowDown'});
        fireEvent.keyDown(input, {key: 'ArrowDown'});
        expect(screen.getAllByRole('option')[2]).toHaveAttribute('aria-selected', 'true');

        fireEvent.change(input, {target: {value: 'st_'}});

        expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true');
    });

    it('should list overloaded routines once', () => {
        connectionData.tables = [];
        connectionData.routines = [
            {name: 'approx_percentile', routine_type: 'FUNCTION'},
            {name: 'approx_percentile', routine_type: 'FUNCTION'},
            {name: 'approx_percentile', routine_type: 'FUNCTION'},
        ];
        renderPalette({state: {activePalette: 'objects'}});

        expect(screen.getAllByRole('option')).toHaveLength(1);
    });

    it('should only list objects from the schemas selected in the explorer', () => {
        connectionData.capabilities = {schemas: true};
        connectionData.tables = [];
        connectionData.schemas = ['public', 'topology'];
        connectionData.selectedSchemas = ['public'];
        connectionData.schemaDataMap = {
            public: {
                tables: [{name: 'users'}],
                views: [],
                routines: [],
                triggers: [],
                isLoading: false,
                isLoaded: true,
            },
            topology: {
                tables: [],
                views: [],
                routines: [{name: 'st_union', routine_type: 'FUNCTION'}],
                triggers: [],
                isLoading: false,
                isLoaded: true,
            },
        };
        renderPalette({state: {activePalette: 'objects'}});

        expect(
            screen.getAllByRole('option').map((option) => option.getAttribute('aria-label')),
        ).toEqual(['users']);
    });

    it('should cap the rendered rows while still counting every match', () => {
        connectionData.routines = Array.from(
            {length: MAX_VISIBLE_PALETTE_RESULTS + 50},
            (_, index) => ({
                name: `fn_${index}`,
                routine_type: 'FUNCTION',
            }),
        );
        renderPalette({state: {activePalette: 'objects'}});

        expect(screen.getAllByRole('option')).toHaveLength(MAX_VISIBLE_PALETTE_RESULTS);
        expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-label', 'users');
    });

    it('should render database objects through the same palette', () => {
        renderPalette({state: {activePalette: 'objects'}});

        expect(screen.getByText('users')).toBeInTheDocument();
        expect(screen.queryByText('commandPalette.commands.openSettings')).not.toBeInTheDocument();
    });

    it('should execute object navigation through the active scope runtime', async () => {
        const {closePalette} = renderPalette({
            state: {activePalette: 'objects'},
        });

        fireEvent.click(screen.getByRole('option', {name: /users/i}));

        await waitFor(() =>
            expect(openEditorMock).toHaveBeenCalledWith({
                kind: 'table',
                initialQuery: 'SELECT * FROM "public"."users"',
                tableName: 'users',
                schema: 'public',
                targetConnectionId: 'connection-1',
            }),
        );
        expect(navigateMock).not.toHaveBeenCalled();
        expect(closePalette).toHaveBeenCalledTimes(1);
    });

    it('should select the opened table in the explorer', async () => {
        renderPalette({state: {activePalette: 'objects'}});

        fireEvent.click(screen.getByRole('option', {name: /users/i}));

        await waitFor(() => expect(setActiveTableMock).toHaveBeenCalledWith('users', 'public'));
    });

    it('should not touch the explorer selection when the palette targets another connection', async () => {
        databaseState.activeConnectionId = 'connection-2';
        renderPalette({state: {activePalette: 'objects'}});

        fireEvent.click(screen.getByRole('option', {name: /users/i}));

        await waitFor(() => expect(openEditorMock).toHaveBeenCalled());
        expect(setActiveTableMock).not.toHaveBeenCalled();
    });

    it('should execute object quick actions through the shared pipeline', async () => {
        const {closePalette} = renderPalette({
            state: {activePalette: 'objects'},
        });

        fireEvent.click(
            screen.getByRole('button', {
                name: 'editor.quickNavigator.actions.generateSql',
            }),
        );

        expect(
            await screen.findByText('Generate SQL for connection-1/public/users'),
        ).toBeInTheDocument();
        expect(closePalette).toHaveBeenCalledTimes(1);
    });

    it('should preserve the full table target for inspect actions', async () => {
        renderPalette({state: {activePalette: 'objects'}});

        fireEvent.click(
            screen.getByRole('button', {
                name: 'editor.quickNavigator.actions.inspect',
            }),
        );

        expect(await screen.findByText('Inspect connection-1/public/users')).toBeInTheDocument();
    });

    it('should preserve the routine-specific error with its original reason', async () => {
        connectionData.tables = [];
        connectionData.routines = [{name: 'refresh_users', routine_type: 'FUNCTION'}];
        invokeMock.mockRejectedValueOnce(new Error('permission denied'));
        const {closePalette} = renderPalette({
            state: {activePalette: 'objects'},
        });

        fireEvent.click(screen.getByRole('option', {name: /refresh_users/i}));

        await waitFor(() =>
            expect(showAlertMock).toHaveBeenCalledWith(
                'sidebar.failGetRoutineDefinitionError: permission denied',
                {kind: 'error'},
            ),
        );
        expect(closePalette).toHaveBeenCalledTimes(1);
        expect(screen.queryByText('commandPalette.executionError')).not.toBeInTheDocument();
    });

    it('should preserve the trigger-specific error with its original reason', async () => {
        connectionData.tables = [];
        connectionData.triggers = [
            {
                name: 'audit_users',
                table_name: 'users',
                event: 'UPDATE',
                timing: 'AFTER',
            },
        ];
        invokeMock.mockRejectedValueOnce(new Error('unsupported trigger'));
        const {closePalette} = renderPalette({
            state: {activePalette: 'objects'},
        });

        fireEvent.click(screen.getByRole('option', {name: /audit_users/i}));

        await waitFor(() =>
            expect(showAlertMock).toHaveBeenCalledWith(
                'sidebar.failGetTriggerDefinitionError: unsupported trigger',
                {kind: 'error'},
            ),
        );
        expect(closePalette).toHaveBeenCalledTimes(1);
        expect(screen.queryByText('commandPalette.executionError')).not.toBeInTheDocument();
    });
});
