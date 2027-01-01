import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Connections} from '@/pages/Connections';
import {invoke} from '@tauri-apps/api/core';
import type {ConnectionGroup, SavedConnection} from '@/contexts/DatabaseContext';
import {STANDALONE_CONNECTION_CAPABILITIES, type ConnectionCapabilities} from '@/api/session';
import type {PluginManifest} from '@/types/plugins';
import {uiStateStore} from '@/utils/uiStateStore';

const mocks = vi.hoisted(() => ({
    connect: vi.fn(),
    connectionGroups: [] as ConnectionGroup[],
    moveGroupToParent: vi.fn(),
    reorderGroups: vi.fn(),
    moveConnectionToGroup: vi.fn(),
    connections: [] as SavedConnection[],
    createSqliteDatabase: vi.fn(),
    drivers: [] as PluginManifest[],
    loadConnections: vi.fn(),
    navigate: vi.fn(),
    openConnectionInNewWindow: vi.fn(),
    reorderConnectionsInGroup: vi.fn(),
    settings: {autoConnectLastConnection: false},
    isSettingsLoading: false,
    locationState: null as unknown,
    locationKey: 'initial',
    capabilities: null as unknown as ConnectionCapabilities,
    toggleGroupCollapsed: vi.fn(),
}));

mocks.capabilities = STANDALONE_CONNECTION_CAPABILITIES;

vi.mock('lucide-react', async (importOriginal) => ({
    ...(await importOriginal<typeof import('lucide-react')>()),
    AlertCircle: () => null,
    AppWindow: () => null,
    ChevronDown: () => null,
    ChevronRight: () => null,
    Check: () => null,
    Database: () => null,
    Download: () => null,
    Edit: () => null,
    Folder: () => null,
    FolderInput: () => null,
    FolderPlus: () => null,
    FolderTree: () => null,
    LayoutGrid: () => null,
    List: () => null,
    Loader2: () => null,
    Plus: () => null,
    Search: () => null,
    Share2: () => null,
    Trash2: () => null,
    Users: () => null,
    X: () => null,
}));

vi.mock('react-router-dom', async (importOriginal) => ({
    ...(await importOriginal<typeof import('react-router-dom')>()),
    useLocation: () => ({state: mocks.locationState, key: mocks.locationKey}),
    useNavigate: () => mocks.navigate,
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        connect: mocks.connect,
        disconnect: vi.fn(),
        isConnectionOpen: () => false,
        isConnectionOpenAnywhere: () => false,
        switchConnection: vi.fn(),
        connectionGroups: mocks.connectionGroups,
        createGroupPath: vi.fn(),
        updateGroup: vi.fn(),
        moveGroupToParent: mocks.moveGroupToParent,
        deleteGroup: vi.fn(),
        moveConnectionToGroup: mocks.moveConnectionToGroup,
        reorderConnectionsInGroup: mocks.reorderConnectionsInGroup,
        reorderGroups: mocks.reorderGroups,
        toggleGroupCollapsed: mocks.toggleGroupCollapsed,
        loadConnections: mocks.loadConnections,
        connections: mocks.connections,
    }),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({call: invoke}),
}));

const platformMock = vi.hoisted(() => ({
    negotiation: {environment: 'tauri'},
    downloadFile: vi.fn(),
    currentWindowLabel: vi.fn(() => 'main'),
}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => platformMock,
}));

vi.mock('@/hooks/useDrivers', () => ({
    useDrivers: () => ({drivers: mocks.drivers, allDrivers: mocks.drivers, installedPlugins: []}),
}));

vi.mock('@/hooks/usePluginRegistry', () => ({
    usePluginRegistry: () => ({
        plugins: [],
        updates: [],
        loading: false,
        error: null,
        refresh: vi.fn(),
    }),
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: mocks.settings, isLoading: mocks.isSettingsLoading}),
}));

vi.mock('@/hooks/useConnectionCapabilities', () => ({
    useConnectionCapabilities: () => mocks.capabilities,
}));

vi.mock('@/hooks/useConnectionTags', () => ({
    useConnectionTags: () => ({
        tags: [],
        refresh: vi.fn().mockResolvedValue(undefined),
        createTag: vi.fn(),
        updateTag: vi.fn(),
        deleteTag: vi.fn(),
    }),
}));

vi.mock('@/hooks/useOpenConnectionInNewWindow', () => ({
    useOpenConnectionInNewWindow: () => mocks.openConnectionInNewWindow,
}));

vi.mock('@/hooks/useCreateSqliteDatabase', () => ({
    useCreateSqliteDatabase: () => ({
        createSqliteDatabase: mocks.createSqliteDatabase,
        isCreating: false,
    }),
}));

// Connections.tsx also calls useConnectionCatalogue directly (for the
// migration outcome toast's repo_url lookup) — mock it the same way.
vi.mock('@/hooks/useConnectionCatalogue', () => ({
    useConnectionCatalogue: () => ({
        groups: [],
        facets: [],
        loading: false,
        registryOffline: false,
        registry: [],
        refresh: vi.fn(),
    }),
}));

// The page reads the team share status on mount; these tests are not about
// the share, so it is simply absent.
vi.mock('@/hooks/useTeamShare', () => ({
    useTeamShare: () => ({
        status: null,
        setStatus: vi.fn(),
        refresh: vi.fn(),
        setConnectionsShared: vi.fn(),
    }),
}));

vi.mock('@/components/modals/NewConnectionModal', () => ({
    NewConnectionModal: ({
        promptForPassword,
        onSave,
        onClose,
        initialConnection,
    }: {
        promptForPassword?: boolean;
        onSave: () => void;
        onClose: () => void;
        initialConnection?: SavedConnection;
    }) =>
        promptForPassword ? (
            <button
                data-id={initialConnection?.id}
                onClick={() => {
                    onSave();
                    onClose();
                }}
            >
                save-password
            </button>
        ) : (
            <button data-id={initialConnection?.id} onClick={onClose}>
                close-editor
            </button>
        ),
}));

vi.mock('@/components/modals/ConfirmModal', () => ({
    ConfirmModal: ({isOpen, onConfirm}: {isOpen: boolean; onConfirm: () => void}) =>
        isOpen ? <button onClick={onConfirm}>confirm-modal-confirm</button> : null,
}));

vi.mock('@/components/modals/ExportConnectionsModal', () => ({
    ExportConnectionsModal: () => null,
}));

vi.mock('@/components/modals/ImportFromAppModal', () => ({
    ImportFromAppModal: () => null,
}));

const sqliteConnection = {
    id: 'sqlite-1',
    name: 'customers',
    params: {
        driver: 'sqlite',
        database: '/tmp/customers.db',
    },
};

describe('Connections SQLite database action', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.connections = [];
        mocks.isSettingsLoading = false;
        mocks.settings.autoConnectLastConnection = false;
        mocks.connect.mockResolvedValue(undefined);
        mocks.createSqliteDatabase.mockResolvedValue(sqliteConnection);
        mocks.loadConnections.mockResolvedValue(undefined);
    });

    it('creates, refreshes, and opens a database from the empty state', async () => {
        render(<Connections />);

        fireEvent.click(screen.getByText('connections.newSqliteDatabase.menuLabel'));

        await waitFor(() => {
            expect(mocks.createSqliteDatabase).toHaveBeenCalledTimes(1);
            expect(mocks.loadConnections).toHaveBeenCalledTimes(2);
            expect(mocks.connect).toHaveBeenCalledWith('sqlite-1');
            expect(mocks.navigate).toHaveBeenCalledWith('/connections/sqlite-1/editor');
        });
    });

    it('does not open the created database after Add supersedes the pending reload', async () => {
        render(<Connections />);
        let finish!: () => void;
        mocks.loadConnections.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                }),
        );
        fireEvent.click(screen.getByText('connections.newSqliteDatabase.menuLabel'));
        await waitFor(() => expect(mocks.loadConnections).toHaveBeenCalledTimes(2));
        fireEvent.click(screen.getByText('connections.createFirst'));
        expect(await screen.findByText('close-editor')).toBeInTheDocument();
        await act(async () => finish());
        expect(mocks.connect).not.toHaveBeenCalled();
        expect(mocks.navigate).not.toHaveBeenCalled();
    });

    it('also exposes the action in the add-connection menu', () => {
        render(<Connections />);

        fireEvent.click(screen.getByTitle('connections.addConnection'));

        expect(screen.getAllByText('connections.newSqliteDatabase.menuLabel')).toHaveLength(2);
    });

    it('shows a creation error without attempting to connect', async () => {
        mocks.createSqliteDatabase.mockRejectedValue(new Error('permission denied'));
        render(<Connections />);

        fireEvent.click(screen.getByText('connections.newSqliteDatabase.menuLabel'));

        expect(await screen.findByText('connections.newSqliteDatabase.error')).toBeInTheDocument();
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    it('waits for persisted settings before deciding whether to restore a session', async () => {
        mocks.connections = [sqliteConnection];
        mocks.settings.autoConnectLastConnection = true;
        mocks.isSettingsLoading = true;
        const {rerender} = render(<Connections />);
        expect(invoke).not.toHaveBeenCalledWith('get_last_open_connections');
        // The actual setting disables restore; the default must never win the race.
        mocks.settings.autoConnectLastConnection = false;
        mocks.isSettingsLoading = false;
        rerender(<Connections />);
        expect(invoke).not.toHaveBeenCalledWith('get_last_open_connections');
        expect(mocks.connect).not.toHaveBeenCalled();
    });

    it('keeps the editor when startup restoration finishes after Add', async () => {
        mocks.connections = [sqliteConnection];
        mocks.settings.autoConnectLastConnection = true;
        vi.mocked(invoke).mockImplementation(async (cmd) =>
            cmd === 'get_last_open_connections' ? ['sqlite-1'] : 'sqlite-1',
        );
        let finish!: () => void;
        mocks.connect.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                }),
        );
        render(<Connections />);
        await waitFor(() =>
            expect(mocks.connect).toHaveBeenCalledWith('sqlite-1', {activate: true}),
        );
        fireEvent.click(screen.getAllByText('connections.addConnection')[0]);
        await act(async () => finish());
        expect(await screen.findByText('close-editor')).toBeInTheDocument();
        expect(mocks.navigate).not.toHaveBeenCalled();
        vi.mocked(invoke).mockReset();
    });
});

describe('Connecting without a saved password', () => {
    const params = {driver: 'postgresql', database: 'orders', username: 'demo'};
    const denied = 'FATAL: password authentication failed for user "demo"';
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.settings.autoConnectLastConnection = false;
        mocks.drivers = [
            {
                id: 'postgresql',
                name: 'PostgreSQL',
                capabilities: {sql_dialect: 'postgres'},
            } as PluginManifest,
        ];
        mocks.connections = [{id: 'orders', name: 'Orders', params}];
        mocks.connect.mockResolvedValue(undefined);
    });
    afterEach(() => {
        mocks.drivers = [];
        mocks.locationState = null;
        mocks.locationKey = 'initial';
        mocks.capabilities = STANDALONE_CONNECTION_CAPABILITIES;
    });
    function openOrders() {
        render(<Connections />);
        fireEvent.doubleClick(document.querySelector('[data-connection-id="orders"]')!);
    }
    it('refreshes after credential entry and waits for an explicit connection request', async () => {
        mocks.connect.mockRejectedValueOnce(new Error(denied));
        openOrders();
        fireEvent.click(await screen.findByText('save-password'));
        await waitFor(() => expect(mocks.loadConnections).toHaveBeenCalled());
        expect(mocks.connect).toHaveBeenCalledTimes(1);
        expect(mocks.navigate).not.toHaveBeenCalled();
        fireEvent.doubleClick(document.querySelector('[data-connection-id="orders"]')!);
        await waitFor(() =>
            expect(mocks.navigate).toHaveBeenCalledWith('/connections/orders/editor'),
        );
        expect(mocks.connect.mock.calls).toEqual([['orders'], ['orders']]);
    });
    it('opens a trust connection without prompting', async () => {
        openOrders();
        await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
        expect(screen.queryByText('save-password')).toBeNull();
    });
    it('opens a fresh connection from the menu during password recovery', async () => {
        mocks.connect.mockRejectedValueOnce(new Error(denied));
        const {rerender} = render(<Connections />);
        fireEvent.doubleClick(document.querySelector('[data-connection-id="orders"]')!);
        expect(await screen.findByText('save-password')).toHaveAttribute('data-id', 'orders');
        mocks.locationState = {openNew: true};
        mocks.locationKey = 'new-from-menu';
        rerender(<Connections />);
        expect(await screen.findByText('close-editor')).not.toHaveAttribute('data-id');
        expect(screen.queryByText('save-password')).toBeNull();
    });
    it('opens once per route request and supersedes the previous connection attempt', async () => {
        let finish!: () => void;
        mocks.connect.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                }),
        );
        const {rerender} = render(<Connections />);
        fireEvent.doubleClick(document.querySelector('[data-connection-id="orders"]')!);
        mocks.locationState = {openNew: true};
        mocks.locationKey = 'new-1';
        rerender(<Connections />);
        fireEvent.click(await screen.findByText('close-editor'));
        await act(async () => finish());
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(screen.queryByText('close-editor')).toBeNull();
        mocks.locationKey = 'new-2';
        rerender(<Connections />);
        expect(await screen.findByText('close-editor')).toBeInTheDocument();
    });
    it('keeps the newer password draft when an older attempt fails late', async () => {
        let fail!: (error: Error) => void;
        mocks.connections.push({id: 'reports', name: 'Reports', params});
        mocks.connect
            .mockImplementationOnce(
                () =>
                    new Promise((_, reject) => {
                        fail = reject;
                    }),
            )
            .mockRejectedValueOnce(new Error(denied));
        openOrders();
        fireEvent.doubleClick(document.querySelector('[data-connection-id="reports"]')!);
        expect(await screen.findByText('save-password')).toHaveAttribute('data-id', 'reports');
        await act(async () => fail(new Error(denied)));
        expect(screen.getByText('save-password')).toHaveAttribute('data-id', 'reports');
    });
    it.each(['open', 'closed'])(
        'ignores a late failure after a manual editor is %s',
        async (state) => {
            let fail!: (error: Error) => void;
            mocks.connect.mockImplementationOnce(
                () =>
                    new Promise((_, reject) => {
                        fail = reject;
                    }),
            );
            openOrders();
            fireEvent.click(screen.getAllByText('connections.addConnection')[0]);
            const close = await screen.findByText('close-editor');
            if (state === 'closed') fireEvent.click(close);
            await act(async () => fail(new Error(denied)));
            expect(screen.queryByText('save-password')).toBeNull();
            expect(screen.queryByText('connections.failConnect')).toBeNull();
        },
    );
    it('does not navigate on late success after opening and closing an editor', async () => {
        let finish!: () => void;
        mocks.connect.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finish = resolve;
                }),
        );
        openOrders();
        fireEvent.click(screen.getAllByText('connections.addConnection')[0]);
        fireEvent.click(await screen.findByText('close-editor'));
        await act(async () => finish());
        expect(mocks.navigate).not.toHaveBeenCalled();
    });
    it.each([
        ['redacted password', {has_inline_password: true}, denied],
        ['socket', {unix_socket_path: '/tmp/.s.PGSQL.5432'}, denied],
        ['profile', {credential_profile_id: 'profile'}, denied],
        ['keychain', {save_in_keychain: true}, denied],
        ['network', {}, 'connection refused'],
        ['tunnel', {}, 'SSH password authentication failed'],
        ['managed', {}, denied],
    ] as const)('leaves %s failures in the error banner', async (kind, extra, message) => {
        mocks.connections[0].params = {...params, ...extra};
        if (kind === 'managed') mocks.capabilities = {...mocks.capabilities, canUpdate: false};
        mocks.connect.mockRejectedValueOnce(new Error(message));
        openOrders();
        expect(await screen.findByText('connections.failConnect')).toBeInTheDocument();
        expect(screen.queryByText('save-password')).toBeNull();
    });
});

describe('Connections ordering', () => {
    const conn = (id: string, sort_order?: number) =>
        ({
            id,
            name: id,
            params: {driver: 'sqlite', database: `/tmp/${id}.db`},
            sort_order,
        }) as SavedConnection;
    const card = (id: string) =>
        document.querySelector(`[data-connection-id="${id}"]`) as HTMLElement;
    const renderedIds = () =>
        [...document.querySelectorAll('[data-connection-id]')].map((el) =>
            el.getAttribute('data-connection-id'),
        );
    const originalElementFromPoint = document.elementFromPoint;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.settings.autoConnectLastConnection = false;
        mocks.isSettingsLoading = false;
        mocks.reorderConnectionsInGroup.mockResolvedValue(undefined);
    });

    afterEach(() => {
        document.elementFromPoint = originalElementFromPoint;
    });

    it('lists connections without a sort order after ordered ones', () => {
        mocks.connections = [conn('fresh'), conn('b', 1), conn('a', 0)];
        render(<Connections />);
        expect(renderedIds()).toEqual(['a', 'b', 'fresh']);
    });

    const atRect = (el: HTMLElement) => {
        el.getBoundingClientRect = () =>
            ({top: 0, bottom: 80, left: 0, right: 60, height: 80, width: 60}) as DOMRect;
        return el;
    };

    afterEach(() => {
        mocks.connectionGroups = [];
    });

    it('places a connection after the card when dropped on its right half', async () => {
        mocks.connections = [conn('a', 0), conn('b', 1), conn('c', 2)];
        render(<Connections />);
        document.elementFromPoint = vi.fn(() => atRect(card('c')));

        fireEvent.mouseDown(card('a'), {button: 0, clientX: 0, clientY: 0});
        fireEvent.mouseMove(document, {clientX: 40, clientY: 40});
        expect(screen.getByTestId('connection-drop-after')).toBeInTheDocument();
        fireEvent.mouseUp(document, {clientX: 40, clientY: 40});

        await waitFor(() =>
            expect(mocks.reorderConnectionsInGroup).toHaveBeenCalledWith([
                ['b', 0],
                ['c', 1],
                ['a', 2],
            ]),
        );
    });
});

describe('Connections view mode', () => {
    const layout = () => document.querySelector('[data-connection-id]')?.parentElement;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.settings.autoConnectLastConnection = false;
        mocks.isSettingsLoading = false;
        mocks.connections = [sqliteConnection];
    });

    it('opens in grid view when nothing is saved', () => {
        render(<Connections />);
        expect(layout()).toHaveClass('grid');
    });

    it('keeps the selected view after leaving the page and coming back', () => {
        const {unmount} = render(<Connections />);
        fireEvent.click(screen.getByTitle('connections.listView'));
        expect(layout()).not.toHaveClass('grid');
        unmount();

        const second = render(<Connections />);
        expect(layout()).not.toHaveClass('grid');
        fireEvent.click(screen.getByTitle('connections.gridView'));
        second.unmount();

        render(<Connections />);
        expect(layout()).toHaveClass('grid');
    });

    it('restores the selected view when the app starts again', () => {
        const {unmount} = render(<Connections />);
        fireEvent.click(screen.getByTitle('connections.listView'));
        unmount();
        // A new start only has what was persisted, not the in-memory values.
        uiStateStore.reset();

        render(<Connections />);
        expect(layout()).not.toHaveClass('grid');
    });
});

describe('Connections delete', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.settings.autoConnectLastConnection = false;
        mocks.isSettingsLoading = false;
        mocks.connections = [sqliteConnection as SavedConnection];
    });

    it('shows the backend error when a delete fails instead of failing silently', async () => {
        vi.mocked(invoke).mockImplementation(async (cmd: string) => {
            if (cmd === 'delete_connection') {
                throw 'Failed to read the stored connection URI from the OS keychain';
            }
            return undefined;
        });
        render(<Connections />);

        fireEvent.click(screen.getAllByTitle('connections.delete')[0]);
        fireEvent.click(screen.getByText('confirm-modal-confirm'));

        expect(await screen.findByText(/connections\.failDelete/)).toBeInTheDocument();
    });
});

describe('Connections drop next to a card in another folder', () => {
    const originalElementFromPoint = document.elementFromPoint;

    afterEach(() => {
        document.elementFromPoint = originalElementFromPoint;
        mocks.connectionGroups = [];
    });

    it('moves the connection into that folder at the marked position', async () => {
        vi.clearAllMocks();
        mocks.settings.autoConnectLastConnection = false;
        mocks.isSettingsLoading = false;
        mocks.connectionGroups = [{id: 'g', name: 'G', collapsed: false, sort_order: 0}];
        mocks.connections = [
            {id: 'a', name: 'a', params: {driver: 'sqlite', database: '/tmp/a.db'}},
            {
                id: 'b',
                name: 'b',
                params: {driver: 'sqlite', database: '/tmp/b.db'},
                group_id: 'g',
                sort_order: 0,
            },
        ] as SavedConnection[];
        mocks.moveConnectionToGroup.mockResolvedValue(undefined);
        mocks.reorderConnectionsInGroup.mockResolvedValue(undefined);
        render(<Connections />);
        const target = document.querySelector('[data-connection-id="b"]') as HTMLElement;
        target.getBoundingClientRect = () =>
            ({top: 0, bottom: 80, left: 0, right: 60, height: 80, width: 60}) as DOMRect;
        document.elementFromPoint = vi.fn(() => target);

        const source = document.querySelector('[data-connection-id="a"]') as HTMLElement;
        fireEvent.mouseDown(source, {button: 0, clientX: 0, clientY: 0});
        fireEvent.mouseMove(document, {clientX: 50, clientY: 40});
        fireEvent.mouseUp(document, {clientX: 50, clientY: 40});

        await waitFor(() => {
            expect(mocks.moveConnectionToGroup).toHaveBeenCalledWith('a', 'g', 1);
            expect(mocks.reorderConnectionsInGroup).toHaveBeenCalledWith([
                ['b', 0],
                ['a', 1],
            ]);
        });
    });
});

describe('Connections folder drag', () => {
    const originalElementFromPoint = document.elementFromPoint;
    const header = (id: string) =>
        document.querySelector(`[data-group-header-id="${id}"]`) as HTMLElement;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.connections = [sqliteConnection as SavedConnection];
        mocks.settings.autoConnectLastConnection = false;
        mocks.isSettingsLoading = false;
        mocks.connectionGroups = [
            {id: 'pg', name: 'PG', collapsed: false, sort_order: 0},
            {id: 'ch', name: 'CH', collapsed: false, sort_order: 1},
            {id: 'pg-in-ch', name: 'PG2', collapsed: false, sort_order: 0, parent_id: 'ch'},
        ];
        mocks.moveGroupToParent.mockResolvedValue(undefined);
        mocks.reorderGroups.mockResolvedValue(undefined);
    });

    afterEach(() => {
        document.elementFromPoint = originalElementFromPoint;
        mocks.connectionGroups = [];
    });

    it('moves a nested folder back to the top level when dropped above a root folder', async () => {
        render(<Connections />);
        const target = header('pg');
        target.getBoundingClientRect = () =>
            ({top: 100, bottom: 130, left: 0, right: 500, height: 30, width: 500}) as DOMRect;
        document.elementFromPoint = vi.fn(() => target);

        const grip = header('pg-in-ch').querySelector('[data-group-grip]') as HTMLElement;
        fireEvent.mouseDown(grip, {clientX: 0, clientY: 0});
        fireEvent.mouseMove(document, {clientX: 50, clientY: 102});
        expect(screen.getByTestId('group-drop-before')).toBeInTheDocument();
        fireEvent.mouseUp(document, {clientX: 50, clientY: 102});

        await waitFor(() => {
            expect(mocks.moveGroupToParent).toHaveBeenCalledWith('pg-in-ch', null);
            expect(mocks.reorderGroups).toHaveBeenCalledWith([
                ['pg-in-ch', 0],
                ['pg', 1],
                ['ch', 2],
            ]);
        });
    });
});

describe('Connections link errors', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.connections = [];
        mocks.loadConnections.mockResolvedValue(undefined);
    });

    afterEach(() => {
        mocks.locationState = null;
    });

    it('explains why a connection link did not open', () => {
        mocks.locationState = {connectionLinkError: 'Connection not found'};

        render(<Connections />);

        expect(screen.getByText('connections.linkUnavailable')).toBeInTheDocument();
    });

    it('shows no banner on a normal visit', () => {
        render(<Connections />);

        expect(screen.queryByText('connections.linkUnavailable')).not.toBeInTheDocument();
    });
});

describe('Connections in managed mode', () => {
    const card = (id: string) =>
        document.querySelector(`[data-connection-id="${id}"]`) as HTMLElement | null;
    const managedConnection = (id: string, group_id?: string) =>
        ({
            id,
            name: id,
            group_id,
            params: {driver: 'sqlite', database: `/tmp/${id}.db`},
        }) as SavedConnection;
    const managed: ConnectionCapabilities = {
        ...STANDALONE_CONNECTION_CAPABILITIES,
        managed: true,
        canCreate: false,
        canUpdate: false,
        canDelete: false,
        canDuplicate: false,
        canImport: false,
        canExport: false,
        canTest: false,
        canEditBranding: false,
        canEditOrganization: false,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.settings.autoConnectLastConnection = false;
        mocks.isSettingsLoading = false;
        mocks.connections = [managedConnection('a'), managedConnection('b', 'g1')];
        mocks.connectionGroups = [
            {id: 'g1', name: 'Group', collapsed: false, sort_order: 0, parent_id: null},
        ] as ConnectionGroup[];
        mocks.capabilities = managed;
        mocks.drivers = [
            {
                id: 'sqlite',
                name: 'SQLite',
                capabilities: {
                    schemas: false,
                    views: true,
                    routines: false,
                    file_based: true,
                    folder_based: false,
                    identifier_quote: '"',
                    alter_primary_key: false,
                },
            },
        ] as unknown as never[];
    });

    afterEach(() => {
        mocks.capabilities = STANDALONE_CONNECTION_CAPABILITIES;
        mocks.connections = [];
        mocks.connectionGroups = [];
        mocks.drivers = [];
    });

    it('explains that the connections are managed and hides every management action', () => {
        render(<Connections />);

        expect(screen.getByTestId('managed-connections-notice')).toBeInTheDocument();
        expect(screen.queryByText('connections.addConnection')).not.toBeInTheDocument();
        expect(screen.queryByTitle('connections.addConnection')).not.toBeInTheDocument();
        expect(screen.queryByTitle('groups.newGroup')).not.toBeInTheDocument();
        expect(screen.queryByTitle('connections.export')).not.toBeInTheDocument();
        for (const title of ['connections.edit', 'connections.clone', 'connections.delete']) {
            expect(screen.queryByTitle(title)).not.toBeInTheDocument();
        }
    });

    it('keeps the connections usable', () => {
        render(<Connections />);

        expect(card('a')).toBeInTheDocument();
        expect(card('b')).toBeInTheDocument();
        expect(screen.getAllByTitle('connections.connect')).toHaveLength(2);
    });

    it('offers no bulk selection when nothing can be done with a selection', () => {
        render(<Connections />);

        expect(card('a')?.querySelector('[aria-pressed]')).toBeNull();
    });

    it('offers bulk selection when a selection can be exported, moved or deleted', () => {
        mocks.capabilities = {...managed, canExport: true};
        render(<Connections />);

        expect(card('a')?.querySelector('[aria-pressed]')).not.toBeNull();
    });

    describe('dragging a connection onto another', () => {
        const originalElementFromPoint = document.elementFromPoint;
        const drag = () => {
            const target = card('b')!;
            target.getBoundingClientRect = () =>
                ({top: 0, bottom: 80, left: 0, right: 60, height: 80, width: 60}) as DOMRect;
            document.elementFromPoint = vi.fn(() => target);
            fireEvent.mouseDown(card('a')!, {button: 0, clientX: 0, clientY: 0});
            fireEvent.mouseMove(document, {clientX: 40, clientY: 40});
            fireEvent.mouseUp(document, {clientX: 40, clientY: 40});
        };

        afterEach(() => {
            document.elementFromPoint = originalElementFromPoint;
        });

        it('does nothing when the session cannot change groups', () => {
            render(<Connections />);

            drag();

            expect(screen.queryByTestId('connection-drop-after')).not.toBeInTheDocument();
            expect(mocks.moveConnectionToGroup).not.toHaveBeenCalled();
            expect(mocks.reorderConnectionsInGroup).not.toHaveBeenCalled();
        });

        it('moves it when the session may change groups', async () => {
            mocks.capabilities = {...managed, canEditOrganization: true};
            render(<Connections />);

            drag();

            await waitFor(() =>
                expect(
                    mocks.moveConnectionToGroup.mock.calls.length +
                        mocks.reorderConnectionsInGroup.mock.calls.length,
                ).toBeGreaterThan(0),
            );
        });
    });

    it('shows the group without rename, subfolder or menu actions', () => {
        render(<Connections />);

        expect(screen.getByText('Group')).toBeInTheDocument();
        expect(screen.queryByTitle('Add subfolder')).not.toBeInTheDocument();
        fireEvent.contextMenu(screen.getByText('Group'));
        expect(screen.queryByText('groups.rename')).not.toBeInTheDocument();
        expect(screen.queryByText('groups.delete')).not.toBeInTheDocument();
    });

    it('collapses a group in this view without saving it to the shared groups', () => {
        render(<Connections />);
        expect(card('b')).not.toBeNull();

        fireEvent.click(screen.getByText('Group'));

        expect(card('b')).toBeNull();
        expect(mocks.toggleGroupCollapsed).not.toHaveBeenCalled();
    });

    it('saves a collapsed group when the session may change groups', async () => {
        mocks.capabilities = {...managed, canEditOrganization: true};
        render(<Connections />);

        fireEvent.click(screen.getByText('Group'));

        await waitFor(() => expect(mocks.toggleGroupCollapsed).toHaveBeenCalledWith('g1'));
    });

    it('shows a managed empty state without a way to create a connection', () => {
        mocks.connections = [];
        render(<Connections />);

        expect(screen.getByText('managed.noConnections')).toBeInTheDocument();
        expect(screen.queryByText('connections.createFirst')).not.toBeInTheDocument();
        expect(screen.queryByText('connections.importFromApp.menuLabel')).not.toBeInTheDocument();
        expect(
            screen.queryByText('connections.newSqliteDatabase.menuLabel'),
        ).not.toBeInTheDocument();
    });

    it('lets an operator allow organization on its own', () => {
        mocks.capabilities = {...managed, canEditOrganization: true};
        render(<Connections />);

        expect(screen.getByTitle('groups.newGroup')).toBeInTheDocument();
        expect(screen.queryByTitle('connections.export')).not.toBeInTheDocument();
        expect(screen.queryByTitle('connections.addConnection')).not.toBeInTheDocument();
        expect(screen.queryByTitle('connections.delete')).not.toBeInTheDocument();
    });

    it('is unchanged outside managed mode', () => {
        mocks.capabilities = STANDALONE_CONNECTION_CAPABILITIES;
        render(<Connections />);

        expect(screen.queryByTestId('managed-connections-notice')).not.toBeInTheDocument();
        expect(screen.getByTitle('connections.addConnection')).toBeInTheDocument();
        expect(screen.getByTitle('groups.newGroup')).toBeInTheDocument();
        expect(screen.getByTitle('connections.export')).toBeInTheDocument();
        expect(card('a')?.querySelector('[aria-pressed]')).not.toBeNull();
        expect(screen.getAllByTitle('connections.edit')).toHaveLength(2);
        expect(screen.getAllByTitle('connections.delete')).toHaveLength(2);
    });
});

describe('Connections driver filter', () => {
    const makeConnection = (
        id: string,
        name: string,
        driver: SavedConnection['params']['driver'],
        groupId?: string,
    ) =>
        ({
            id,
            name,
            group_id: groupId,
            params: {driver, database: `/tmp/${id}.db`},
        }) as SavedConnection;

    const card = (id: string) =>
        document.querySelector(`[data-connection-id="${id}"]`) as HTMLElement | null;

    const filterTrigger = () => screen.getByRole('button', {name: 'connections.filterByDriver'});

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.settings.autoConnectLastConnection = false;
        mocks.isSettingsLoading = false;
        mocks.capabilities = STANDALONE_CONNECTION_CAPABILITIES;
        mocks.connections = [];
        mocks.connectionGroups = [];
        mocks.drivers = [];
        mocks.loadConnections.mockResolvedValue(undefined);
    });

    afterEach(() => {
        mocks.connections = [];
        mocks.connectionGroups = [];
        mocks.drivers = [];
    });

    it('builds driver options dynamically from saved connections including plugin drivers', () => {
        mocks.drivers = [
            {
                id: 'duckdb',
                name: 'DuckDB',
                capabilities: {
                    schemas: true,
                    views: true,
                    routines: false,
                    file_based: true,
                    folder_based: false,
                    identifier_quote: '"',
                    alter_primary_key: false,
                },
            } as PluginManifest,
            {id: 'clickhouse', name: 'ClickHouse'} as PluginManifest,
        ];
        mocks.connections = [
            makeConnection('c1', 'Primary PG', 'postgres'),
            makeConnection('c2', 'Analytics', 'duckdb'),
            makeConnection('c3', 'Local Cache', 'sqlite'),
            makeConnection('c4', 'Replica PG', 'postgres'),
        ];

        render(<Connections />);

        expect(filterTrigger()).toHaveTextContent('connections.allDrivers');
        fireEvent.click(filterTrigger());

        const options = screen.getAllByRole('option').map((opt) => opt.textContent);
        expect(options).toEqual(['connections.allDrivers', 'DuckDB', 'PostgreSQL', 'SQLite']);
    });

    it('filters by exact driver and hides groups without matching connections', () => {
        mocks.drivers = [
            {
                id: 'duckdb',
                name: 'DuckDB',
                capabilities: {
                    schemas: true,
                    views: true,
                    routines: false,
                    file_based: true,
                    folder_based: false,
                    identifier_quote: '"',
                    alter_primary_key: false,
                },
            } as PluginManifest,
        ];
        mocks.connectionGroups = [
            {id: 'g1', name: 'Backend'} as ConnectionGroup,
            {id: 'g2', name: 'Analytics'} as ConnectionGroup,
        ];
        mocks.connections = [
            makeConnection('pg-main', 'Primary PG', 'postgres', 'g1'),
            makeConnection('sq-cache', 'PostgreSQL Backup', 'sqlite', 'g1'),
            makeConnection('duck-1', 'Warehouse', 'duckdb', 'g2'),
            makeConnection('pg-un', 'Scratch PG', 'postgres'),
        ];

        render(<Connections />);

        fireEvent.click(filterTrigger());
        fireEvent.click(screen.getByRole('option', {name: 'PostgreSQL'}));

        expect(filterTrigger()).toHaveAttribute('data-active', 'true');
        expect(card('pg-main')).not.toBeNull();
        expect(card('pg-un')).not.toBeNull();
        expect(card('sq-cache')).toBeNull();
        expect(card('duck-1')).toBeNull();
        expect(screen.getByText('Backend')).toBeInTheDocument();
        expect(screen.queryByText('Analytics')).not.toBeInTheDocument();
    });

    it('combines search and driver filter across grid and list views and clears filter', () => {
        mocks.connections = [
            makeConnection('pg-prod', 'Prod DB', 'postgres'),
            makeConnection('pg-staging', 'Staging DB', 'postgres'),
            makeConnection('sq-prod', 'Prod Local', 'sqlite'),
        ];

        render(<Connections />);

        const searchInput = screen.getByPlaceholderText('connections.searchPlaceholder');
        fireEvent.change(searchInput, {target: {value: 'Prod'}});

        expect(card('pg-prod')).not.toBeNull();
        expect(card('sq-prod')).not.toBeNull();
        expect(card('pg-staging')).toBeNull();

        fireEvent.click(filterTrigger());
        fireEvent.click(screen.getByRole('option', {name: 'PostgreSQL'}));

        expect(card('pg-prod')).not.toBeNull();
        expect(card('sq-prod')).toBeNull();
        expect(card('pg-staging')).toBeNull();

        fireEvent.click(screen.getByTitle('connections.listView'));
        expect(card('pg-prod')).not.toBeNull();
        expect(card('sq-prod')).toBeNull();
        expect(card('pg-staging')).toBeNull();

        fireEvent.change(searchInput, {target: {value: 'missing'}});
        expect(screen.getByText('connections.noSearchResults')).toBeInTheDocument();
        expect(screen.getByText('connections.clearDriverFilter')).toBeInTheDocument();

        fireEvent.click(screen.getByText('connections.clearDriverFilter'));
        expect(filterTrigger()).toHaveTextContent('connections.allDrivers');
        expect(screen.queryByText('connections.clearDriverFilter')).not.toBeInTheDocument();

        fireEvent.change(searchInput, {target: {value: ''}});
        expect(card('pg-prod')).not.toBeNull();
        expect(card('pg-staging')).not.toBeNull();
        expect(card('sq-prod')).not.toBeNull();

        fireEvent.click(screen.getByTitle('connections.gridView'));
        expect(card('pg-prod')).not.toBeNull();
        expect(card('pg-staging')).not.toBeNull();
        expect(card('sq-prod')).not.toBeNull();
    });

    it('resets the active driver filter when the final connection for that driver is removed', () => {
        const pgConn = makeConnection('pg-1', 'Primary PG', 'postgres');
        const sqliteConn = makeConnection('sq-1', 'Local SQLite', 'sqlite');
        mocks.connections = [pgConn, sqliteConn];

        const {rerender} = render(<Connections />);

        fireEvent.click(filterTrigger());
        fireEvent.click(screen.getByRole('option', {name: 'SQLite'}));

        expect(card('sq-1')).not.toBeNull();
        expect(card('pg-1')).toBeNull();
        expect(filterTrigger()).toHaveTextContent('SQLite');

        mocks.connections = [pgConn];
        rerender(<Connections />);

        expect(filterTrigger()).toHaveTextContent('connections.allDrivers');
        expect(filterTrigger()).not.toHaveAttribute('data-active');

        expect(card('pg-1')).not.toBeNull();
        const sqliteReadded = makeConnection('sq-2', 'SQLite Readded', 'sqlite');
        mocks.connections = [pgConn, sqliteReadded];
        rerender(<Connections />);

        expect(filterTrigger()).toHaveTextContent('connections.allDrivers');
        expect(filterTrigger()).not.toHaveAttribute('data-active');
        expect(card('pg-1')).not.toBeNull();
        expect(card('sq-2')).not.toBeNull();
    });

    it('supports opening and selecting a driver option with ArrowDown and Enter', () => {
        mocks.connections = [
            makeConnection('my-1', 'Analytics MySQL', 'mysql'),
            makeConnection('pg-1', 'Primary PG', 'postgres'),
        ];

        render(<Connections />);

        const trigger = filterTrigger();
        fireEvent.keyDown(trigger, {key: 'ArrowDown'});

        const listbox = screen.getByRole('listbox', {name: 'connections.filterByDriver'});
        fireEvent.keyDown(listbox, {key: 'ArrowDown'});
        fireEvent.keyDown(listbox, {key: 'Enter'});

        expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
        expect(filterTrigger()).toHaveTextContent('MySQL');
        expect(card('my-1')).not.toBeNull();
        expect(card('pg-1')).toBeNull();
    });
});
