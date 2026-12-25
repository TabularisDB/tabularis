import {describe, it, expect, vi, beforeEach} from 'vitest';
import {renderHook, waitFor, act} from '@testing-library/react';
import React from 'react';
import {DatabaseProvider} from '@/contexts/DatabaseProvider';
import {EditorProvider} from '@/contexts/EditorProvider';
import {
    TransactionGuardContext,
    type TransactionGuardContextType,
} from '@/contexts/TransactionGuardContext';
import {PlatformCapabilitiesContext} from '@/contexts/PlatformCapabilitiesContext';
import type {PlatformCapabilities} from '@/platform/capabilities';
import {useDatabase} from '@/hooks/useDatabase';
import {useEditor} from '@/hooks/useEditor';
import {useOpenConnectionInNewWindow} from '@/hooks/useOpenConnectionInNewWindow';

// Fake backend shared by every "window": it stores what the real commands store.
const disk = new Map<string, string>();
const saves: {connectionId: string; queries: string[]}[] = [];
let loadFails = false;
let saveFails = false;
// Holds back the answer to a save that is already on disk.
let saveAnswer = Promise.resolve();
let loads: string[] = [];
let released: string[] = [];

const connections = ['A', 'B'].map((id) => ({
    id,
    name: id,
    params: {driver: 'mysql', host: 'h', database: id.toLowerCase()},
}));
const manifest = {
    id: 'mysql',
    name: 'MySQL',
    version: '1.0.0',
    description: '',
    default_port: 3306,
    capabilities: {schemas: false, views: false, routines: false, identifier_quote: '`'},
};

interface SavedPreferences {
    tabs: {query: string}[];
}
interface BackendArgs {
    connectionId: string;
    sessionId: string;
    preferences: SavedPreferences;
}

async function backend(command: string, args: BackendArgs): Promise<unknown> {
    switch (command) {
        case 'get_connections':
            return connections;
        case 'get_connections_with_groups':
            return {connections, groups: []};
        case 'get_driver_manifest':
            return manifest;
        case 'open_saved_connection':
            return 'ok';
        case 'load_editor_preferences': {
            loads.push(args.connectionId);
            if (loadFails) throw new Error('EOF while parsing a string');
            const raw = disk.get(args.connectionId);
            return raw ? JSON.parse(raw) : null;
        }
        case 'save_editor_preferences':
            if (saveFails) throw new Error('No space left on device');
            disk.set(args.connectionId, JSON.stringify(args.preferences));
            saves.push({
                connectionId: args.connectionId,
                queries: args.preferences.tabs.map((t) => t.query),
            });
            await saveAnswer;
            return null;
        case 'release_query_session':
            released.push(args.sessionId);
            return null;
        case 'get_tables':
        case 'get_views':
        case 'get_routines':
        case 'get_triggers':
        case 'get_registered_drivers':
        case 'get_open_connections':
        case 'get_schemas':
            return [];
        default:
            return null;
    }
}

vi.mock('@tauri-apps/api/core', () => ({
    invoke: vi.fn(),
    isTauri: vi.fn(() => false),
}));
vi.mock('@tauri-apps/api/event', () => ({listen: vi.fn(() => Promise.resolve(() => {}))}));
vi.mock('@/utils/autocomplete', () => ({clearAutocompleteCache: vi.fn()}));
vi.mock('@/hooks/useTabularisClient', () => {
    const client = {
        call: (command: string, request: BackendArgs) => backend(command, request),
        subscribe: vi.fn(() => Promise.resolve(() => {})),
    };
    return {useTabularisClient: () => client};
});
vi.mock('@/hooks/useSettings', () => {
    const value = {settings: {activeExternalDrivers: []}, updateSetting: vi.fn(), isLoading: false};
    return {useSettings: () => value};
});

const platform = {
    openConnectionRoute: vi.fn(async () => {}),
    closeRoute: vi.fn(async () => {}),
} as unknown as PlatformCapabilities;
// What the guard does with a close: run it at once, unless a test holds it back.
let onGuarded = (run: () => void) => run();
const guard: TransactionGuardContextType = {
    guardTabs: (_tabs, run) => onGuarded(run),
    guardConnection: (_id, run) => run(),
};

const appWindow = () => {
    const wrapper = ({children}: {children: React.ReactNode}) => (
        <PlatformCapabilitiesContext.Provider value={platform}>
            <TransactionGuardContext.Provider value={guard}>
                <DatabaseProvider>
                    <EditorProvider>{children}</EditorProvider>
                </DatabaseProvider>
            </TransactionGuardContext.Provider>
        </PlatformCapabilitiesContext.Provider>
    );
    return renderHook(
        () => ({
            db: useDatabase(),
            editor: useEditor(),
            openInNewWindow: useOpenConnectionInNewWindow(),
        }),
        {wrapper},
    );
};
type Win = ReturnType<typeof appWindow>;

const stored = (id: string): string[] => {
    const preferences: SavedPreferences = JSON.parse(disk.get(id) ?? '{"tabs":[]}');
    return preferences.tabs.map((t) => t.query);
};

async function connect(win: Win, id: string) {
    await act(async () => {
        await win.result.current.db.loadConnections();
        await win.result.current.db.connect(id);
    });
    await waitFor(() => {
        expect(win.result.current.db.activeConnectionId).toBe(id);
        expect(win.result.current.editor.tabs.length).toBeGreaterThan(0);
        expect(win.result.current.editor.tabs.every((t) => t.connectionId === id)).toBe(true);
    });
}

async function type(win: Win, sql: string) {
    await act(async () => {
        const {tabs, updateTab} = win.result.current.editor;
        updateTab(tabs[0].id, {query: sql});
    });
    await waitFor(() => expect(saves.at(-1)?.queries[0]).toBe(sql));
}

const OLD = 'SELECT 1; -- typed in the main window';
const NEW = 'SELECT 2; -- an hour of work typed in the connection window';

async function scenario(mainKeepsB: boolean) {
    const main = appWindow();
    if (mainKeepsB) await connect(main, 'B');
    await connect(main, 'A');
    await type(main, OLD);

    // "Open in new window" on A: the real hook, which detaches A from main.
    await act(async () => {
        await main.result.current.openInNewWindow('A', 'A');
    });
    expect(main.result.current.db.openConnectionIds).toEqual(mainKeepsB ? ['B'] : []);

    const second = appWindow();
    await connect(second, 'A');
    expect(second.result.current.editor.tabs[0].query).toBe(OLD);
    await type(second, NEW);
    second.unmount(); // the user closes the connection window
    expect(stored('A')).toEqual([NEW]);

    // Later the user opens A again from the main window.
    await connect(main, 'A');
    return main;
}

beforeEach(() => {
    disk.clear();
    saves.length = 0;
    loads = [];
    released = [];
    loadFails = false;
    saveFails = false;
    saveAnswer = Promise.resolve();
    onGuarded = (run) => run();
    localStorage.clear();
});

/** A main window with B open and A active, its Console holding OLD. */
async function mainWithBoth() {
    const main = appWindow();
    await connect(main, 'B');
    await connect(main, 'A');
    await type(main, OLD);
    return main;
}

async function disconnect(win: Win, id: string) {
    await act(async () => {
        await win.result.current.db.disconnect(id);
    });
}

const shown = (win: Win) => win.result.current.editor.tabs.map((t) => t.query);

describe('tabs of a connection used in another window (main window reconnects)', () => {
    it('keeps the SQL written in the connection window after "Open in new window"', async () => {
        const main = await scenario(true);
        expect(shown(main)).toEqual([NEW]);
        expect(stored('A')).toEqual([NEW]);
    });

    it('keeps it when the main window had no other connection open', async () => {
        const main = await scenario(false);
        expect(shown(main)).toEqual([NEW]);
        expect(stored('A')).toEqual([NEW]);
    });

    it('keeps it when the connection was disconnected before the window opened', async () => {
        const main = await mainWithBoth();
        await disconnect(main, 'A');
        const second = appWindow();
        await connect(second, 'A');
        await type(second, NEW);
        second.unmount();
        await connect(main, 'A');
        expect(shown(main)).toEqual([NEW]);
        expect(stored('A')).toEqual([NEW]);
    });

    it('does not release the query sessions the connection window continues', async () => {
        const main = await mainWithBoth();
        await act(async () => {
            await main.result.current.openInNewWindow('A', 'A');
        });
        await act(async () => {});
        expect(released).toEqual([]);
    });

    it('does not bring back a tab closed in the connection window', async () => {
        const main = await mainWithBoth();
        await act(async () => {
            main.result.current.editor.addTab(
                {title: 'Extra', query: 'SELECT 3'},
                {forceNew: true},
            );
        });
        await waitFor(() => expect(stored('A')).toEqual([OLD, 'SELECT 3']));
        await act(async () => {
            await main.result.current.openInNewWindow('A', 'A');
        });
        const second = appWindow();
        await connect(second, 'A');
        await act(async () => {
            second.result.current.editor.closeTab(second.result.current.editor.tabs[1].id);
        });
        await waitFor(() => expect(stored('A')).toEqual([OLD]));
        second.unmount();
        await connect(main, 'A');
        expect(shown(main)).toEqual([OLD]);
        expect(stored('A')).toEqual([OLD]);
    });

    it('keeps results and pending edits of tabs nobody changed', async () => {
        const main = await mainWithBoth();
        const result = {columns: ['id'], rows: [[1]], affected_rows: 0};
        const pendingChanges = {'1': {pkOriginalValue: 1, changes: {id: 2}}};
        await act(async () => {
            const {tabs, updateTab} = main.result.current.editor;
            updateTab(tabs[0].id, {result, pendingChanges});
        });
        await disconnect(main, 'A');
        await connect(main, 'A');
        expect(main.result.current.editor.tabs[0].result).toEqual(result);
        expect(main.result.current.editor.tabs[0].pendingChanges).toEqual(pendingChanges);
    });

    it('keeps a change made while another connection was active', async () => {
        const main = await mainWithBoth();
        const id = main.result.current.editor.tabs[0].id;
        const pendingChanges = {'1': {pkOriginalValue: 1, changes: {id: 2}}};
        await act(async () => {
            main.result.current.db.switchConnection('B');
        });
        // A late update for A, which the save effect does not write.
        await act(async () => {
            main.result.current.editor.updateTab(id, {query: 'SELECT 9', pendingChanges});
        });
        await disconnect(main, 'A');
        await connect(main, 'A');
        expect(shown(main)).toEqual(['SELECT 9']);
        expect(main.result.current.editor.tabs[0].pendingChanges).toEqual(pendingChanges);
        expect(stored('A')).toEqual(['SELECT 9']);
    });

    it('keeps the tabs it has when the saved ones cannot be read', async () => {
        const main = await mainWithBoth();
        await disconnect(main, 'A');
        loadFails = true;
        await connect(main, 'A');
        expect(shown(main)).toEqual([OLD]);
        expect(stored('A')).toEqual([OLD]);
    });

    it('restores the tabs when the only open connection reconnects', async () => {
        const main = appWindow();
        await connect(main, 'A');
        await type(main, OLD);
        await disconnect(main, 'A');
        await connect(main, 'A');
        expect(shown(main)).toEqual([OLD]);
        expect(stored('A')).toEqual([OLD]);
    });

    it('keeps SQL whose save failed', async () => {
        const main = await mainWithBoth();
        saveFails = true;
        await act(async () => {
            const {tabs, updateTab} = main.result.current.editor;
            updateTab(tabs[0].id, {query: NEW});
        });
        expect(stored('A')).toEqual([OLD]);
        await disconnect(main, 'A');
        saveFails = false;
        await connect(main, 'A');
        expect(shown(main)).toEqual([NEW]);
        expect(stored('A')).toEqual([NEW]);
    });

    it('keeps a new tab whose save failed after all tabs were closed', async () => {
        const main = await mainWithBoth();
        await act(async () => {
            const {tabs, closeTab} = main.result.current.editor;
            closeTab(tabs[0].id);
        });
        await waitFor(() => expect(stored('A')).toEqual([]));
        saveFails = true;
        await act(async () => {
            main.result.current.editor.addTab({title: 'New', query: NEW}, {forceNew: true});
        });
        await disconnect(main, 'A');
        saveFails = false;
        await connect(main, 'A');
        expect(shown(main)).toEqual([NEW]);
        expect(stored('A')).toEqual([NEW]);
    });

    it('keeps a later change when the last save has not been answered yet', async () => {
        const main = await mainWithBoth();
        const {tabs, updateTab} = main.result.current.editor;
        let answer = () => {};
        saveAnswer = new Promise((resolve) => {
            answer = resolve;
        });
        await act(async () => updateTab(tabs[0].id, {query: 'SELECT 1'}));
        expect(stored('A')).toEqual(['SELECT 1']);
        await act(async () => {
            main.result.current.db.switchConnection('B');
        });
        await act(async () => updateTab(tabs[0].id, {query: NEW}));
        await disconnect(main, 'A');
        await act(async () => {
            await main.result.current.db.connect('A');
        });
        await act(async () => answer());
        await waitFor(() => expect(shown(main)).toEqual([NEW]));
        expect(stored('A')).toEqual([NEW]);
    });

    it('selects a tab that is still open when the stored selection was closed', async () => {
        const main = await mainWithBoth();
        const kept = main.result.current.editor.tabs[0].id;
        await act(async () => {
            main.result.current.editor.addTab(
                {title: 'Extra', query: 'SELECT 3'},
                {forceNew: true},
            );
        });
        await waitFor(() => expect(stored('A')).toEqual([OLD, 'SELECT 3']));
        const {tabs, closeTab} = main.result.current.editor;
        // The close waits for the transaction guard while the user switches away.
        let proceed = () => {};
        onGuarded = (run) => {
            proceed = run;
        };
        await act(async () => closeTab(tabs[1].id));
        await act(async () => {
            main.result.current.db.switchConnection('B');
        });
        await act(async () => proceed());
        await disconnect(main, 'A');
        await connect(main, 'A');
        expect(shown(main)).toEqual([OLD]);
        expect(main.result.current.editor.activeTabId).toBe(kept);
    });

    it('does not read storage again on an ordinary connection switch', async () => {
        const main = await mainWithBoth();
        loads = [];
        await act(async () => {
            main.result.current.db.switchConnection('B');
        });
        await waitFor(() => expect(main.result.current.editor.tabsLoaded).toBe(true));
        await act(async () => {
            main.result.current.db.switchConnection('A');
        });
        await waitFor(() => expect(shown(main)).toEqual([OLD]));
        expect(loads).toEqual([]);
    });
});
