import {act, render, waitFor} from '@testing-library/react';
import {memo} from 'react';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {CommandPaletteProvider} from '@/contexts/CommandPaletteProvider';
import {CommandPaletteScopeBridge} from '@/components/layout/CommandPaletteScopeBridge';
import {useCommandPaletteDispatch, useCommandPaletteState} from '@/hooks/useCommandPalette';
import {useCommandPaletteActionItems} from '@/hooks/useCommandPaletteActionItems';
import type {
    CommandPaletteDispatchContextType,
    CommandPaletteStateContextType,
} from '@/contexts/CommandPaletteContext';
import type {PaletteItem} from '@/types/palette';
import {ROOT_COMMAND_SCOPE_ID} from '@/utils/commandScopeStore';
import {createPaletteSearch} from '@/utils/paletteItems';

vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({shortcuts: [], overrides: {}, isMac: true}),
}));

const navigateMock = vi.fn();
const addTabMock = vi.fn(() => 'console-tab');
const connectMock = vi.fn<(connectionId: string) => Promise<void>>().mockResolvedValue();
const switchConnectionMock = vi.fn();

const databaseState: {
    activeConnectionId: string | null;
    activeDriver: string | null;
    activeDatabaseName: string | null;
    activeSchema: string | null;
    connections: Array<{
        id: string;
        name: string;
        params: {driver: string; database: string};
    }>;
    openConnectionIds: string[];
    connect: typeof connectMock;
    switchConnection: typeof switchConnectionMock;
} = {
    activeConnectionId: 'connection-1',
    activeDriver: 'postgres',
    activeDatabaseName: 'app',
    activeSchema: 'public',
    connections: [],
    openConnectionIds: [],
    connect: connectMock,
    switchConnection: switchConnectionMock,
};

const editorState = {
    activeTab: {
        id: 'table-tab',
        type: 'table' as const,
        connectionId: 'connection-1',
        activeTable: 'users',
        schema: 'public',
    },
    addTab: addTabMock,
};

vi.mock('react-router-dom', async (importOriginal) => {
    const actual = await importOriginal<typeof import('react-router-dom')>();
    return {
        ...actual,
        useLocation: () => ({pathname: '/editor'}),
        useNavigate: () => navigateMock,
    };
});

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => databaseState,
}));

vi.mock('@/hooks/useEditor', () => ({
    useEditor: () => editorState,
}));

vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: () => ({
        explorerConnectionId: 'connection-1',
        isSplitVisible: false,
        splitView: null,
    }),
}));

interface PaletteContexts {
    items: PaletteItem[];
    dispatch: CommandPaletteDispatchContextType;
    state: CommandPaletteStateContextType;
}

function ContextConsumer({onContexts}: {onContexts: (contexts: PaletteContexts) => void}) {
    const items = useCommandPaletteActionItems(vi.fn(), vi.fn());
    const dispatch = useCommandPaletteDispatch();
    const state = useCommandPaletteState();
    onContexts({items, dispatch, state});
    return null;
}

function PaletteTestHarness({onContexts}: {onContexts: (contexts: PaletteContexts) => void}) {
    const {activePalette} = useCommandPaletteState();

    return (
        <>
            <CommandPaletteScopeBridge scopeId={ROOT_COMMAND_SCOPE_ID} />
            {activePalette === 'actions' ? (
                <ContextConsumer onContexts={onContexts} />
            ) : (
                <DispatchAndStateConsumer onContexts={onContexts} />
            )}
        </>
    );
}

function DispatchAndStateConsumer({onContexts}: {onContexts: (contexts: PaletteContexts) => void}) {
    const dispatch = useCommandPaletteDispatch();
    const state = useCommandPaletteState();
    onContexts({
        items: [],
        dispatch,
        state,
    });
    return null;
}

const DispatchConsumer = memo(function DispatchConsumer({onRender}: {onRender: () => void}) {
    useCommandPaletteDispatch();
    onRender();
    return null;
});

describe('CommandPaletteProvider', () => {
    beforeEach(() => {
        navigateMock.mockClear();
        addTabMock.mockClear();
        connectMock.mockClear();
        switchConnectionMock.mockClear();
        databaseState.activeConnectionId = 'connection-1';
        databaseState.connections = [];
        databaseState.openConnectionIds = [];
    });

    it('captures focus at open, keeps it across palette switches, and clears it on close', async () => {
        let palette: PaletteContexts | undefined;
        const {getByRole} = render(
            <CommandPaletteProvider>
                <div className="monaco-editor">
                    <textarea aria-label="SQL editor" />
                </div>
                <button type="button">Outside editor</button>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );
        expect(palette!.state.focusContext).toBeNull();
        const editorInput = getByRole('textbox', {name: 'SQL editor'});
        editorInput.focus();
        act(() => palette!.dispatch.openPalette('actions'));
        expect(palette!.state.focusContext).toEqual({inMonaco: true, inEditable: true});

        const button = getByRole('button', {name: 'Outside editor'});
        button.focus();
        act(() => palette!.dispatch.openPalette('objects'));
        expect(palette!.state.focusContext).toEqual({inMonaco: true, inEditable: true});
        button.blur();
        act(() => palette!.dispatch.closePalette());
        expect(palette!.state.focusContext).toBeNull();
        await waitFor(() => expect(editorInput).toHaveFocus());

        button.focus();
        act(() => palette!.dispatch.openPalette('actions'));
        expect(palette!.state.focusContext).toEqual({inMonaco: false, inEditable: false});
        act(() => palette!.dispatch.closePalette());
        await waitFor(() => expect(button).toHaveFocus());
    });

    it('should expose global and contextual built-in commands', () => {
        let palette: PaletteContexts | undefined;

        render(
            <CommandPaletteProvider>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );

        act(() => palette!.dispatch.openPalette('actions'));

        expect(createPaletteSearch(palette!.items)('').map((item) => item.id)).toEqual([
            'table.open-in-console',
            'table.inspect',
            'table.generate-sql',
            'table.count-rows',
            'app.open-settings',
            'app.open-connections',
            'app.open-data-file',
            'app.show-shortcuts',
            'connection.new-console',
            'editor.toggle-word-wrap',
        ]);
    });

    it('should expose one explicit active palette state', () => {
        let palette: PaletteContexts | undefined;

        render(
            <CommandPaletteProvider>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );

        expect(palette!.state.activePalette).toBeNull();

        act(() => palette!.dispatch.openPalette('objects'));

        expect(palette!.state.activePalette).toBe('objects');
    });

    it('should connect to a saved connection from the palette', async () => {
        databaseState.connections = [
            {
                id: 'connection-1',
                name: 'Primary',
                params: {driver: 'postgres', database: 'app'},
            },
            {
                id: 'connection-2',
                name: 'Analytics',
                params: {driver: 'sqlite', database: 'analytics.db'},
            },
        ];
        databaseState.openConnectionIds = ['connection-1'];
        let palette: PaletteContexts | undefined;

        render(
            <CommandPaletteProvider>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );

        act(() => palette!.dispatch.openPalette('actions'));
        const command = palette!.items.find((item) => item.id === 'connection.switch:connection-2');

        expect(command?.title).toBe('Analytics');
        await act(async () => {
            await command!.primaryAction.execute();
        });

        expect(connectMock).toHaveBeenCalledWith('connection-2');
        expect(switchConnectionMock).not.toHaveBeenCalled();
        expect(navigateMock).toHaveBeenCalledWith('/editor');
    });

    it('should restore focus when the palette is closed through its dispatch', async () => {
        const trigger = document.createElement('button');
        const paletteDialog = document.createElement('div');
        paletteDialog.setAttribute('data-spotlight-palette', '');
        const paletteInput = document.createElement('input');
        paletteDialog.append(paletteInput);
        document.body.append(trigger, paletteDialog);
        trigger.focus();
        let palette: PaletteContexts | undefined;

        render(
            <CommandPaletteProvider>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );

        act(() => palette!.dispatch.openPalette('actions'));
        paletteInput.focus();
        act(() => palette!.dispatch.closePalette());

        await waitFor(() => expect(trigger).toHaveFocus());
        trigger.remove();
        paletteDialog.remove();
    });

    it('should leave focus in a dialog that a command opened', async () => {
        const trigger = document.createElement('button');
        const commandDialogInput = document.createElement('textarea');
        document.body.append(trigger, commandDialogInput);
        trigger.focus();
        let palette: PaletteContexts | undefined;

        render(
            <CommandPaletteProvider>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );

        act(() => palette!.dispatch.openPalette('actions'));
        commandDialogInput.focus();
        act(() => palette!.dispatch.closePalette());
        await new Promise((resolve) => window.requestAnimationFrame(resolve));

        expect(commandDialogInput).toHaveFocus();
        trigger.remove();
        commandDialogInput.remove();
    });

    it('should keep object search closed without an active connection', () => {
        databaseState.activeConnectionId = null;
        let palette: PaletteContexts | undefined;

        render(
            <CommandPaletteProvider>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );

        act(() => palette!.dispatch.openPalette('objects'));

        expect(palette!.state.activePalette).toBeNull();
    });

    it('should open unified search without an active connection', () => {
        databaseState.activeConnectionId = null;
        let palette: PaletteContexts | undefined;

        render(
            <CommandPaletteProvider>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );

        act(() => palette!.dispatch.openPalette('all'));

        expect(palette!.state.activePalette).toBe('all');
    });

    it('should open the current table in a new SQL console', async () => {
        let palette: PaletteContexts | undefined;

        render(
            <CommandPaletteProvider>
                <PaletteTestHarness
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
            </CommandPaletteProvider>,
        );

        act(() => palette!.dispatch.openPalette('actions'));

        const command = palette!.items.find((item) => item.id === 'table.open-in-console');

        await act(async () => {
            await command!.primaryAction.execute();
        });

        // The root scope has no in-place editor, so it routes through route state
        // — the same path every other object navigation uses.
        expect(navigateMock).toHaveBeenCalledWith('/editor', {
            state: {
                kind: 'console',
                initialQuery: 'SELECT * FROM "public"."users"',
                queryName: 'users',
                preventAutoRun: true,
                schema: 'public',
                targetConnectionId: 'connection-1',
            },
        });
        expect(addTabMock).not.toHaveBeenCalled();
    });

    it('should not notify dispatch consumers when the active tab changes', () => {
        const onRender = vi.fn();
        const {rerender} = render(
            <CommandPaletteProvider>
                <DispatchConsumer onRender={onRender} />
            </CommandPaletteProvider>,
        );

        editorState.activeTab = {
            ...editorState.activeTab,
        };

        rerender(
            <CommandPaletteProvider>
                <DispatchConsumer onRender={onRender} />
            </CommandPaletteProvider>,
        );

        expect(onRender).toHaveBeenCalledTimes(1);
    });

    it('should keep dispatch consumers stable while toggling palette state', () => {
        const onRender = vi.fn();
        let palette: PaletteContexts | undefined;
        render(
            <CommandPaletteProvider>
                <DispatchAndStateConsumer
                    onContexts={(contexts) => {
                        palette = contexts;
                    }}
                />
                <DispatchConsumer onRender={onRender} />
            </CommandPaletteProvider>,
        );

        act(() => palette!.dispatch.togglePalette('actions'));
        expect(palette!.state.activePalette).toBe('actions');
        expect(onRender).toHaveBeenCalledTimes(1);

        act(() => palette!.dispatch.togglePalette('actions'));
        expect(palette!.state.activePalette).toBeNull();
        expect(onRender).toHaveBeenCalledTimes(1);
    });
});
