import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {render, screen, fireEvent, waitFor, act, within} from '@testing-library/react';
import {invoke} from '@tauri-apps/api/core';
import {PluginSlotProvider} from '@/contexts/PluginSlotProvider';
import type {SlotContext} from '@/types/pluginSlots';
import {ExplorerSidebar} from '@/components/layout/ExplorerSidebar';
import {useDatabase} from '@/hooks/useDatabase';
import {useSavedQueries} from '@/hooks/useSavedQueries';
import {useQueryHistory} from '@/hooks/useQueryHistory';
import {useAlert} from '@/hooks/useAlert';
import {useConnectionLayoutContext} from '@/hooks/useConnectionLayoutContext';
import {useDrivers} from '@/hooks/useDrivers';
import {useEditor} from '@/hooks/useEditor';
import {useSettings} from '@/hooks/useSettings';
import {useDatabaseObjectNavigation} from '@/hooks/useDatabaseObjectNavigation';
import {clearAutocompleteCache} from '@/utils/autocomplete';
import {openEditor} from '@/utils/editorNavigation';
import {FOLDERS_FILE_UNREADABLE} from '@/utils/savedQueryFolders';
import {UI_STATE_KEYS, uiStateStore} from '@/utils/uiStateStore';
import {tableTransferCommandStore} from '@/utils/tableTransferCommands';

const translateMock = vi.hoisted(() => (key: string) => key);
const toastSpy = vi.hoisted(() => vi.fn());

vi.mock('i18next', () => ({default: {language: 'en', hasResourceBundle: () => true}}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: translateMock}),
}));

vi.mock('@/hooks/useDatabase', () => ({useDatabase: vi.fn()}));
vi.mock('@/hooks/useSavedQueries', () => ({useSavedQueries: vi.fn()}));
vi.mock('@/hooks/useQueryHistory', () => ({useQueryHistory: vi.fn()}));
vi.mock('@/hooks/useAlert', () => ({useAlert: vi.fn()}));
vi.mock('@/hooks/useToast', () => ({
    useToast: () => ({showToast: toastSpy}),
}));
vi.mock('@/hooks/useConnectionLayoutContext', () => ({
    useConnectionLayoutContext: vi.fn(),
}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: vi.fn()}));
vi.mock('@/hooks/useEditor', () => ({useEditor: vi.fn()}));
vi.mock('@/hooks/useSettings', () => ({useSettings: vi.fn()}));
vi.mock('@/hooks/useDatabaseObjectNavigation', () => ({
    useDatabaseObjectNavigation: vi.fn(),
}));
vi.mock('@/hooks/useSecondaryWindows', () => ({
    useSecondaryWindows: () => ({openSchemaDiagram: vi.fn()}),
}));
const platformConfirm = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({chooseInputFile: vi.fn(), confirm: platformConfirm}),
}));
const sidebarEvents = vi.hoisted(() => ({
    schemaChanged: new Set<(payload: {connectionId: string}) => void>(),
}));
const sidebarClient = {
    call: (command: string, request: unknown) => invoke(command, request),
    subscribe: (event: string, handler: (payload: {connectionId: string}) => void) => {
        if (event === 'schema-changed') sidebarEvents.schemaChanged.add(handler);
        return Promise.resolve(() => {
            sidebarEvents.schemaChanged.delete(handler);
        });
    },
};
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => sidebarClient}));
vi.mock('react-router-dom', () => ({useNavigate: () => vi.fn()}));
vi.mock('@/utils/notebookStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/notebookStore')>();
    return {
        ...actual,
        listNotebooks: vi.fn(() => new Promise<never[]>(() => undefined)),
    };
});
vi.mock('@/utils/editorNavigation', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/editorNavigation')>();
    return {...actual, openEditor: vi.fn()};
});

// Stand-in for the parameter dialog: submitting hands the generated SQL to the sidebar's onRun.
vi.mock('@/components/modals/RunRoutineModal', () => ({
    RunRoutineModal: ({onRun}: {onRun: (sql: string) => void}) => (
        <button onClick={() => onRun('SELECT refresh_orders()')}>run-routine-modal</button>
    ),
}));

// Stand-in for the import dialog: shows its target and databases, reports an import into
// that schema (the active one when none was given) and closes.
vi.mock('@/components/modals/ClipboardImportModal', async () => {
    const {useDatabase} = await import('@/hooks/useDatabase');
    return {
        ClipboardImportModal: ({
            schema,
            databases,
            onSuccess,
            onClose,
        }: {
            schema?: string;
            databases?: string[];
            onSuccess: (schema: string | null) => void;
            onClose: () => void;
        }) => {
            const {activeSchema} = useDatabase();
            return (
                <>
                    <span>{`clipboard-import-schema:${schema ?? 'active'}`}</span>
                    <span>{`clipboard-import-databases:${databases?.join(',') ?? 'none'}`}</span>
                    <button onClick={() => onSuccess(schema ?? activeSchema ?? null)}>
                        clipboard-import-success
                    </button>
                    <button onClick={() => onSuccess('analytics')}>
                        clipboard-import-success-analytics
                    </button>
                    <button onClick={onClose}>clipboard-import-close</button>
                </>
            );
        },
    };
});

// Stand-in for the foreign-key dialog: one button reports a created key.
vi.mock('@/components/modals/CreateForeignKeyModal', () => ({
    CreateForeignKeyModal: ({onSuccess}: {onSuccess: () => void}) => (
        <button onClick={onSuccess}>create-foreign-key-success</button>
    ),
}));

// Stand-ins for the other dialogs that change a schema: one button reports success.
vi.mock('@/components/modals/ModifyColumnModal', () => ({
    ModifyColumnModal: ({onSuccess}: {onSuccess: () => void}) => (
        <button onClick={onSuccess}>modify-column-success</button>
    ),
}));
vi.mock('@/components/modals/CreateIndexModal', () => ({
    CreateIndexModal: ({onSuccess}: {onSuccess: () => void}) => (
        <button onClick={onSuccess}>create-index-success</button>
    ),
}));
vi.mock('@/components/modals/CreateTableModal', () => ({
    CreateTableModal: ({onSuccess}: {onSuccess: () => void}) => (
        <button onClick={onSuccess}>create-table-success</button>
    ),
}));

vi.mock('@/utils/autocomplete', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/autocomplete')>();
    return {...actual, clearAutocompleteCache: vi.fn()};
});

// ExplorerSidebar pulls in many lucide icons; use the real module so every icon resolves
// (the global setup mock only stubs a fixed subset).
vi.mock('lucide-react', async (importOriginal) => await importOriginal());

const pluginContext = vi.hoisted(() => vi.fn<(context: SlotContext) => void>());
vi.mock('@/plugins/sandbox/SandboxedPluginFrame', () => ({
    SandboxedPluginFrame: ({module, context}: {module: string; context: SlotContext}) => {
        pluginContext(context);
        const onClose = context.onClose;
        return (
            <button
                type="button"
                onClick={() => {
                    if (typeof onClose === 'function') onClose();
                }}
            >
                {module}
            </button>
        );
    },
}));

const sidebarItemMocks = vi.hoisted(() => ({
    sidebarTableItemProps: [] as Array<Record<string, unknown>>,
    sidebarViewItemProps: [] as Array<Record<string, unknown>>,
    sidebarSchemaItemProps: [] as Array<Record<string, unknown>>,
    sidebarDatabaseItemProps: [] as Array<Record<string, unknown>>,
    sidebarNestedDatabaseItemProps: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/components/layout/sidebar/SidebarTableItem', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('@/components/layout/sidebar/SidebarTableItem')>();
    return {
        ...actual,
        SidebarTableItem: (props: Record<string, unknown>) => {
            sidebarItemMocks.sidebarTableItemProps.push(props);
            return (
                <actual.SidebarTableItem
                    {...(props as Parameters<typeof actual.SidebarTableItem>[0])}
                />
            );
        },
    };
});

vi.mock('@/components/layout/sidebar/SidebarViewItem', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('@/components/layout/sidebar/SidebarViewItem')>();
    return {
        ...actual,
        SidebarViewItem: (props: Record<string, unknown>) => {
            sidebarItemMocks.sidebarViewItemProps.push(props);
            return (
                <actual.SidebarViewItem
                    {...(props as Parameters<typeof actual.SidebarViewItem>[0])}
                />
            );
        },
    };
});

// The grouped layouts hand their drop handlers to these items: record the props,
// as for the table and view items above, so a test can call a handler directly.
vi.mock('@/components/layout/sidebar/SidebarSchemaItem', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('@/components/layout/sidebar/SidebarSchemaItem')>();
    return {
        ...actual,
        SidebarSchemaItem: (props: Record<string, unknown>) => {
            sidebarItemMocks.sidebarSchemaItemProps.push(props);
            return (
                <actual.SidebarSchemaItem
                    {...(props as Parameters<typeof actual.SidebarSchemaItem>[0])}
                />
            );
        },
    };
});
vi.mock('@/components/layout/sidebar/SidebarDatabaseItem', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('@/components/layout/sidebar/SidebarDatabaseItem')>();
    return {
        ...actual,
        SidebarDatabaseItem: (props: Record<string, unknown>) => {
            sidebarItemMocks.sidebarDatabaseItemProps.push(props);
            return (
                <actual.SidebarDatabaseItem
                    {...(props as Parameters<typeof actual.SidebarDatabaseItem>[0])}
                />
            );
        },
    };
});
vi.mock('@/components/layout/sidebar/SidebarNestedDatabaseItem', async (importOriginal) => {
    const actual =
        await importOriginal<
            typeof import('@/components/layout/sidebar/SidebarNestedDatabaseItem')
        >();
    return {
        ...actual,
        SidebarNestedDatabaseItem: (props: Record<string, unknown>) => {
            sidebarItemMocks.sidebarNestedDatabaseItemProps.push(props);
            return (
                <actual.SidebarNestedDatabaseItem
                    {...(props as Parameters<typeof actual.SidebarNestedDatabaseItem>[0])}
                />
            );
        },
    };
});

const DISPLAY = 'could not connect: TLS handshake failed';
const DEBUG = 'InvalidCertificate(UnknownIssuer)\n  caused by: certificate verify failed';
const RAW_ERROR = `${DISPLAY}\n\n${DEBUG}`;

const sidebar = () => (
    <ExplorerSidebar
        sidebarWidth={280}
        startResize={vi.fn()}
        onCollapse={vi.fn()}
        sidebarTab="structure"
        onSidebarTabChange={vi.fn()}
    />
);

const renderSidebar = (wrapper?: typeof PluginSlotProvider) => render(sidebar(), {wrapper});

describe('ExplorerSidebar — schema load error block', () => {
    const connect = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);

    beforeEach(() => {
        vi.clearAllMocks();
        Object.defineProperty(navigator, 'clipboard', {value: {writeText}, configurable: true});

        vi.mocked(useDatabase).mockReturnValue({
            activeConnectionId: 'c1',
            activeCapabilities: {schemas: true},
            schemas: [],
            connectionDataMap: {c1: {error: RAW_ERROR}},
            isLoadingTables: false,
            isLoadingSchemas: false,
            connect,
        } as unknown as ReturnType<typeof useDatabase>);

        vi.mocked(useSavedQueries).mockReturnValue({
            queries: [],
            folders: [],
            deleteQuery: vi.fn(),
            getQueryVersions: vi.fn(),
            restoreQueryVersion: vi.fn(),
            updateQuery: vi.fn(),
            saveQuery: vi.fn(),
        } as unknown as ReturnType<typeof useSavedQueries>);

        vi.mocked(useQueryHistory).mockReturnValue({
            entries: [],
            isLoading: false,
            deleteEntry: vi.fn(),
            clearHistory: vi.fn(),
            recoveryNotice: null,
            dismissRecoveryNotice: vi.fn(),
        } as unknown as ReturnType<typeof useQueryHistory>);

        vi.mocked(useAlert).mockReturnValue({showAlert: vi.fn()} as unknown as ReturnType<
            typeof useAlert
        >);

        vi.mocked(useDrivers).mockReturnValue({
            allDrivers: [],
        } as unknown as ReturnType<typeof useDrivers>);

        vi.mocked(useEditor).mockReturnValue({
            tabs: [],
            openNotebook: vi.fn(),
            updateTab: vi.fn(),
            closeTab: vi.fn(),
        } as unknown as ReturnType<typeof useEditor>);

        vi.mocked(useSettings).mockReturnValue({
            settings: {displayTimezone: 'auto'},
        } as unknown as ReturnType<typeof useSettings>);

        vi.mocked(useConnectionLayoutContext).mockReturnValue({
            splitView: {connectionIds: []},
            isSplitVisible: false,
            explorerConnectionId: null,
            setExplorerConnectionId: vi.fn(),
        } as unknown as ReturnType<typeof useConnectionLayoutContext>);
    });

    it('shows the error title and retry button instead of an empty tree', () => {
        renderSidebar();
        expect(screen.getByText('sidebar.schemaLoadError')).toBeInTheDocument();
        expect(screen.getByText('sidebar.retry')).toBeInTheDocument();
    });

    it('preview shows only the Display part (before the \\n\\n separator)', () => {
        renderSidebar();
        expect(screen.getByText(DISPLAY)).toBeInTheDocument();
        expect(screen.queryByText(RAW_ERROR)).not.toBeInTheDocument();
    });

    it('expanding the chevron reveals the full raw error (debug part) in a <pre>', () => {
        const {container} = renderSidebar();
        expect(container.querySelector('pre')).toBeNull();
        expect(screen.queryByText(/InvalidCertificate/)).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('sidebar.errorDetails'));

        const pre = container.querySelector('pre');
        expect(pre).not.toBeNull();
        expect(pre?.textContent).toContain(DEBUG);
    });

    it('copy button writes the full raw error to the clipboard', () => {
        renderSidebar();
        fireEvent.click(screen.getByText('sidebar.errorDetails'));
        fireEvent.click(screen.getByTitle('sidebar.copyError'));
        expect(writeText).toHaveBeenCalledWith(RAW_ERROR);
    });

    it('retry reconnects the active connection', () => {
        renderSidebar();
        fireEvent.click(screen.getByText('sidebar.retry'));
        expect(connect).toHaveBeenCalledWith('c1');
    });
});

describe('ExplorerSidebar — database object navigation', () => {
    const objectNavigation = {
        open: vi.fn(),
        count: vi.fn(),
        newConsole: vi.fn(),
        openRoutineDefinition: vi.fn(),
        openTriggerDefinition: vi.fn(),
        openDefinition: vi.fn(),
    };

    const routine = {name: 'refresh_orders', routine_type: 'FUNCTION'};
    const trigger = {
        name: 'audit_orders',
        table_name: 'orders',
        event: 'INSERT',
        timing: 'AFTER',
    };
    const databaseState = {
        activeConnectionId: 'c1' as string | null,
        activeDriver: 'postgres',
        activeCapabilities: {routines: true, triggers: true},
        activeTable: null,
        setActiveTable: vi.fn(),
        tables: [{name: 'orders'}],
        views: [{name: 'active_orders'}],
        routines: [routine],
        triggers: [trigger] as Array<typeof trigger>,
        schemas: [] as string[],
        connectionDataMap: {c1: {}},
        schemaDataMap: {},
        databaseDataMap: {},
        selectedSchemas: [] as string[],
        selectedDatabases: [] as string[],
        connections: [],
        isLoadingTables: false,
        isLoadingSchemas: false,
        connect: vi.fn(),
    };

    beforeEach(() => {
        vi.clearAllMocks();

        databaseState.activeConnectionId = 'c1';
        databaseState.triggers = [trigger];

        vi.mocked(useDatabaseObjectNavigation).mockReturnValue(
            objectNavigation as unknown as ReturnType<typeof useDatabaseObjectNavigation>,
        );

        // No `schemas` capability keeps the sidebar in its flat layout, where tables,
        // views, routines and triggers all render off the connection root.
        vi.mocked(useDatabase).mockReturnValue(
            databaseState as unknown as ReturnType<typeof useDatabase>,
        );

        vi.mocked(useSavedQueries).mockReturnValue({
            queries: [],
            folders: [],
            deleteQuery: vi.fn(),
            getQueryVersions: vi.fn(),
            restoreQueryVersion: vi.fn(),
            updateQuery: vi.fn(),
            saveQuery: vi.fn(),
        } as unknown as ReturnType<typeof useSavedQueries>);

        vi.mocked(useQueryHistory).mockReturnValue({
            entries: [],
            isLoading: false,
            deleteEntry: vi.fn(),
            clearHistory: vi.fn(),
            recoveryNotice: null,
            dismissRecoveryNotice: vi.fn(),
        } as unknown as ReturnType<typeof useQueryHistory>);

        vi.mocked(useAlert).mockReturnValue({
            showAlert: vi.fn(),
        } as unknown as ReturnType<typeof useAlert>);

        vi.mocked(useDrivers).mockReturnValue({
            allDrivers: [],
        } as unknown as ReturnType<typeof useDrivers>);

        vi.mocked(useEditor).mockReturnValue({
            tabs: [],
            openNotebook: vi.fn(),
            updateTab: vi.fn(),
            closeTab: vi.fn(),
        } as unknown as ReturnType<typeof useEditor>);

        vi.mocked(useSettings).mockReturnValue({
            settings: {displayTimezone: 'auto'},
        } as unknown as ReturnType<typeof useSettings>);

        vi.mocked(useConnectionLayoutContext).mockReturnValue({
            splitView: {connectionIds: []},
            isSplitVisible: false,
            explorerConnectionId: null,
            setExplorerConnectionId: vi.fn(),
        } as unknown as ReturnType<typeof useConnectionLayoutContext>);
    });

    const openContextMenuOn = (name: string) => {
        renderSidebar();
        fireEvent.contextMenu(screen.getByText(name));
    };

    describe('Explorer plugin menus', () => {
        const renderPlugins = (overrides: Record<string, unknown>) => {
            vi.mocked(useDatabase).mockReturnValue({
                ...databaseState,
                activeDriver: 'custom-driver',
                activeDatabaseName: 'primary',
                ...overrides,
            } as unknown as ReturnType<typeof useDatabase>);
            vi.mocked(useDrivers).mockReturnValue({
                allDrivers: [],
                installedPlugins: [{id: 'tools'}],
            } as unknown as ReturnType<typeof useDrivers>);
            vi.mocked(invoke).mockImplementation(async (command) =>
                command === 'get_plugin_manifest'
                    ? {
                          id: 'tools',
                          ui_extensions: [
                              {
                                  slot: 'explorer.view.context-menu.items',
                                  module: 'diagram.js',
                                  driver: 'custom-driver',
                              },
                              {
                                  slot: 'explorer.view.context-menu.items',
                                  module: 'other.js',
                                  driver: 'other',
                              },
                              {slot: 'explorer.table.context-menu.items', module: 'table.js'},
                          ],
                      }
                    : undefined,
            );
            return renderSidebar(PluginSlotProvider);
        };

        it('adds only matching actions below built-ins and closes without opening the object', async () => {
            renderPlugins({});
            fireEvent.contextMenu(screen.getByText('active_orders'));
            const action = await screen.findByText('diagram.js');
            expect(screen.queryByText('other.js')).toBeNull();
            expect(screen.queryByText('table.js')).toBeNull();
            expect(
                screen.getByText('sidebar.showData').closest('button')?.parentElement
                    ?.lastElementChild,
            ).toContainElement(action);
            expect(pluginContext.mock.lastCall?.[0]).toMatchObject({
                connectionId: 'c1',
                driver: 'custom-driver',
                schema: null,
                database: 'primary',
                objectName: 'active_orders',
                objectType: 'view',
            });
            fireEvent.click(action);
            expect(screen.queryByText('sidebar.showData')).toBeNull();
            expect(objectNavigation.open).not.toHaveBeenCalled();
        });

        it('uses the clicked database for a table in a flat multi-database tree', async () => {
            renderPlugins({
                activeCapabilities: {schemas: false, file_based: false},
                selectedDatabases: ['archive'],
                activeSchema: 'primary',
                databaseDataMap: {archive: {tables: [{name: 'archived_orders'}], isLoaded: true}},
            });
            fireEvent.click(screen.getByText('archive'));
            fireEvent.contextMenu(screen.getByText('archived_orders'));
            await screen.findByText('table.js');
            expect(screen.queryByText('diagram.js')).toBeNull();
            expect(pluginContext.mock.lastCall?.[0]).toMatchObject({
                objectType: 'table',
                objectName: 'archived_orders',
                schema: 'archive',
                database: 'archive',
            });
        });

        it('keeps the clicked schema and database distinct in a nested tree', async () => {
            renderPlugins({
                activeCapabilities: {schemas: true, file_based: false, views: true},
                selectedDatabases: ['warehouse'],
                activeSchema: 'public',
                nestedDatabaseDataMap: {
                    warehouse: {
                        schemasLoaded: true,
                        schemas: ['sales'],
                        selectedSchemas: ['sales'],
                        schemaDataMap: {sales: {views: [{name: 'recent_orders'}], isLoaded: true}},
                    },
                },
            });
            fireEvent.click(screen.getByText('warehouse'));
            fireEvent.click(screen.getByText('sales'));
            fireEvent.contextMenu(screen.getByText('recent_orders'));
            await screen.findByText('diagram.js');
            expect(pluginContext.mock.lastCall?.[0]).toMatchObject({
                objectName: 'recent_orders',
                schema: 'sales',
                database: 'warehouse',
            });
        });

        it.each([
            ['file', {file_based: true}],
            ['folder', {folder_based: true}],
            ['unknown', null],
        ])('keeps local paths private with %s driver capabilities', async (_, capabilities) => {
            renderPlugins({
                activeCapabilities: capabilities,
                activeDatabaseName: '/private/orders.db',
            });
            fireEvent.contextMenu(screen.getByText('orders'));
            await screen.findByText('table.js');
            expect(pluginContext.mock.lastCall?.[0].database).toBeNull();
        });

        it('does not send an open menu target to a different connection', async () => {
            const {rerender} = renderPlugins({});
            fireEvent.contextMenu(screen.getByText('active_orders'));
            await screen.findByText('diagram.js');
            vi.mocked(useDatabase).mockReturnValue({
                ...databaseState,
                activeConnectionId: 'c2',
                activeDriver: 'custom-driver',
            } as unknown as ReturnType<typeof useDatabase>);
            rerender(sidebar());
            expect(screen.queryByText('diagram.js')).toBeNull();
        });

        it('adds no wrapper when no plugin is installed', () => {
            openContextMenuOn('active_orders');
            expect(
                screen
                    .getByText('sidebar.showData')
                    .closest('button')
                    ?.parentElement?.querySelector('[data-slot]'),
            ).toBeNull();
        });
    });

    it('double-clicking a table opens it', () => {
        renderSidebar();
        fireEvent.doubleClick(screen.getByText('orders'));
        expect(objectNavigation.open).toHaveBeenCalledWith('orders', undefined);
    });

    it('double-clicking a view opens it as a non-materialized view', () => {
        renderSidebar();
        fireEvent.doubleClick(screen.getByText('active_orders'));
        expect(objectNavigation.open).toHaveBeenCalledWith('active_orders', undefined, {
            materialized: false,
        });
    });

    it('double-clicking a routine loads its definition', () => {
        renderSidebar();
        fireEvent.click(screen.getByText('sidebar.routines (1)'));
        fireEvent.doubleClick(screen.getByText('refresh_orders'));
        expect(objectNavigation.openRoutineDefinition).toHaveBeenCalledWith(routine, undefined);
    });

    it('double-clicking a trigger loads its definition', () => {
        renderSidebar();
        fireEvent.click(screen.getByText('sidebar.triggers (1)'));
        fireEvent.doubleClick(screen.getByText('audit_orders'));
        expect(objectNavigation.openTriggerDefinition).toHaveBeenCalledWith(trigger, undefined);
    });

    it('context menu — show data opens the table', () => {
        openContextMenuOn('orders');
        fireEvent.click(screen.getByText('sidebar.showData'));
        expect(objectNavigation.open).toHaveBeenCalledWith(
            'orders',
            undefined,
            undefined,
            undefined,
        );
    });

    it('context menu — new console opens a console for the table', () => {
        openContextMenuOn('orders');
        fireEvent.click(screen.getByText('sidebar.newConsole'));
        expect(objectNavigation.newConsole).toHaveBeenCalledWith('orders', undefined, undefined);
    });

    it('context menu — count rows counts the table', () => {
        openContextMenuOn('orders');
        fireEvent.click(screen.getByText('sidebar.countRows'));
        expect(objectNavigation.count).toHaveBeenCalledWith(
            'orders',
            undefined,
            undefined,
            undefined,
        );
    });

    it('context menu — show definition opens the view DDL in a read-only tab', async () => {
        const ddl = 'CREATE OR REPLACE VIEW active_orders AS SELECT 1';
        vi.mocked(invoke).mockResolvedValue(ddl);
        openContextMenuOn('active_orders');
        fireEvent.click(screen.getByText('sidebar.showDefinition'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('get_view_definition', {
                connectionId: 'c1',
                viewName: 'active_orders',
            });
        });
        expect(objectNavigation.openDefinition).toHaveBeenCalledWith(
            ddl,
            'active_orders Definition',
            undefined,
            true,
        );
    });

    it('context menu — copy DDL copies the view definition and shows feedback', async () => {
        const showAlert = vi.fn();
        vi.mocked(useAlert).mockReturnValue({
            showAlert,
        } as unknown as ReturnType<typeof useAlert>);
        const ddl = 'CREATE VIEW active_orders AS SELECT 1';
        vi.mocked(invoke).mockResolvedValue(ddl);
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });

        openContextMenuOn('active_orders');
        await act(async () => {
            fireEvent.click(screen.getByText('sidebar.copyDdl'));
        });
        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith(ddl);
        });
        expect(showAlert).toHaveBeenCalledWith('common.copied', {kind: 'info'});
    });

    it('does not list views when the driver does not support them', () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...databaseState,
            activeCapabilities: {views: false, routines: true, triggers: true},
            views: [{name: 'active_orders'}],
        } as unknown as ReturnType<typeof useDatabase>);
        renderSidebar();
        expect(screen.queryByText('active_orders')).not.toBeInTheDocument();
    });

    const renderMaterializedView = (capabilities: Record<string, unknown>) => {
        vi.mocked(useDatabase).mockReturnValue({
            ...databaseState,
            activeCapabilities: {schemas: true, ...capabilities},
            activeSchema: 'public',
            schemas: ['public', 'sales'],
            selectedSchemas: ['sales'],
            schemaDataMap: {
                sales: {
                    tables: [],
                    views: [],
                    materializedViews: [{name: 'daily_totals'}],
                    routines: [],
                    triggers: [],
                    isLoaded: true,
                    isLoading: false,
                },
            },
        } as unknown as ReturnType<typeof useDatabase>);
        renderSidebar();
        fireEvent.click(screen.getByText('sales'));
        fireEvent.click(screen.getByText('sidebar.materializedViews (1)'));
        fireEvent.contextMenu(screen.getByText('daily_totals'));
    };

    it('context menu — materialized view hides definition items when materialized_views is unset', () => {
        renderMaterializedView({});
        expect(screen.getByText('sidebar.refreshMaterializedView')).toBeInTheDocument();
        expect(screen.queryByText('sidebar.showDefinition')).not.toBeInTheDocument();
        expect(screen.queryByText('sidebar.copyDdl')).not.toBeInTheDocument();
    });

    it('context menu — copy DDL on a materialized view fetches its definition with the schema', async () => {
        const ddl = 'CREATE MATERIALIZED VIEW sales.daily_totals AS SELECT 1';
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'get_materialized_view_definition' ? ddl : [],
        );
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });

        renderMaterializedView({materialized_views: true});
        await act(async () => {
            fireEvent.click(screen.getByText('sidebar.copyDdl'));
        });

        await waitFor(() => {
            expect(writeText).toHaveBeenCalledWith(ddl);
        });
        expect(invoke).toHaveBeenCalledWith('get_materialized_view_definition', {
            connectionId: 'c1',
            viewName: 'daily_totals',
            schema: 'sales',
        });
    });

    it('context menu — run routine opens the call for review without executing it', () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...databaseState,
            activeCapabilities: {...databaseState.activeCapabilities, routine_management: true},
        } as unknown as ReturnType<typeof useDatabase>);
        renderSidebar();
        fireEvent.click(screen.getByText('sidebar.routines (1)'));
        fireEvent.contextMenu(screen.getByText('refresh_orders'));
        fireEvent.click(screen.getByText('routines.menuRun'));
        fireEvent.click(screen.getByText('run-routine-modal'));

        expect(openEditor).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                kind: 'console',
                initialQuery: 'SELECT refresh_orders()',
                preventAutoRun: true,
            }),
        );
    });

    it('schema layout — New routine targets the schema it was opened from, not the active one', async () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...databaseState,
            activeCapabilities: {schemas: true, routines: true, routine_management: true},
            activeSchema: 'public',
            schemas: ['public', 'sales'],
            selectedSchemas: ['sales'],
            schemaDataMap: {
                sales: {
                    tables: [],
                    views: [],
                    routines: [],
                    triggers: [],
                    isLoaded: true,
                    isLoading: false,
                },
            },
        } as unknown as ReturnType<typeof useDatabase>);
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'get_routine_create_template'
                ? 'CREATE PROCEDURE sales.my_procedure()'
                : undefined,
        );
        renderSidebar();

        fireEvent.click(screen.getByText('sales'));
        fireEvent.click(screen.getByTitle('routines.newRoutine'));
        fireEvent.click(screen.getByText('routines.newProcedure'));

        await waitFor(() =>
            expect(openEditor).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({
                    initialQuery: 'CREATE PROCEDURE sales.my_procedure()',
                    schema: 'sales',
                }),
            ),
        );
        expect(invoke).toHaveBeenCalledWith('get_routine_create_template', {
            connectionId: 'c1',
            routineType: 'PROCEDURE',
            schema: 'sales',
        });
    });

    it('empties the completion caches when a foreign key is created, not when it mounts', async () => {
        renderSidebar();
        expect(clearAutocompleteCache).not.toHaveBeenCalled();

        const {onAddForeignKey} = sidebarItemMocks.sidebarTableItemProps.at(-1) as {
            onAddForeignKey: (tableName: string) => void;
        };
        act(() => onAddForeignKey('orders'));
        fireEvent.click(await screen.findByText('create-foreign-key-success'));

        // Completion cached the table's keys before this one existed.
        await waitFor(() => expect(clearAutocompleteCache).toHaveBeenCalledTimes(1));
        expect(clearAutocompleteCache).toHaveBeenCalledWith('c1');
    });

    it('does not empty them again when the explorer moves to another connection', async () => {
        const {rerender} = renderSidebar();
        const {onAddForeignKey} = sidebarItemMocks.sidebarTableItemProps.at(-1) as {
            onAddForeignKey: (tableName: string) => void;
        };
        act(() => onAddForeignKey('orders'));
        fireEvent.click(await screen.findByText('create-foreign-key-success'));
        await waitFor(() => expect(clearAutocompleteCache).toHaveBeenCalledTimes(1));

        // One explorer serves every connection: switching is not a schema change.
        vi.mocked(useDatabase).mockReturnValue({
            ...databaseState,
            activeConnectionId: 'c2',
            connectionDataMap: {c2: {}},
        } as unknown as ReturnType<typeof useDatabase>);
        rerender(
            <ExplorerSidebar
                sidebarWidth={280}
                startResize={vi.fn()}
                onCollapse={vi.fn()}
                sidebarTab="structure"
                onSidebarTabChange={vi.fn()}
            />,
        );

        expect(clearAutocompleteCache).toHaveBeenCalledTimes(1);
        expect(clearAutocompleteCache).not.toHaveBeenCalledWith('c2');
    });

    // Item 1 of the review of #1906. A change made from the explorer empties the
    // completion caches of the connection it ran on, which is not always the one
    // the explorer shows when the driver answers.
    describe('completion caches after a change made in the explorer', () => {
        const objects = {
            tables: [{name: 'orders'}],
            views: [],
            routines: [],
            triggers: [],
            isLoaded: true,
            isLoading: false,
        };
        type Kind = 'index' | 'foreign_key';
        type Handlers = Record<string, (...args: unknown[]) => unknown>;
        const drop = (handlers: Handlers | undefined, kind: Kind, ...scope: string[]) =>
            kind === 'index'
                ? handlers?.onDropIndex('orders', 'idx_orders', ...scope)
                : handlers?.onDropForeignKey('orders', 'fk_orders_customer', ...scope);
        /** Starts a drop whose handler then waits for the driver. */
        const start = (handlers: Handlers | undefined, kind: Kind, ...scope: string[]) =>
            act(() => {
                void drop(handlers, kind, ...scope);
            });

        // One row per copy of the drop handlers: the state that renders the
        // layout, and how the drop of an index or a foreign key is started in it.
        const layouts: Array<[string, Record<string, unknown>, (kind: Kind) => unknown]> = [
            [
                'flat list',
                {},
                (kind) => start(sidebarItemMocks.sidebarTableItemProps.at(-1) as Handlers, kind),
            ],
            [
                'schemas',
                {
                    activeCapabilities: {schemas: true},
                    schemas: ['public'],
                    selectedSchemas: ['public'],
                    schemaDataMap: {public: objects},
                },
                (kind) => start(sidebarItemMocks.sidebarSchemaItemProps.at(-1) as Handlers, kind),
            ],
            [
                'databases',
                {
                    activeCapabilities: {file_based: false, schemas: false},
                    selectedDatabases: ['shop'],
                    databaseDataMap: {shop: objects},
                },
                (kind) => start(sidebarItemMocks.sidebarDatabaseItemProps.at(-1) as Handlers, kind),
            ],
            [
                'databases with schemas',
                {
                    activeCapabilities: {file_based: false, schemas: true},
                    selectedDatabases: ['shop'],
                    nestedDatabaseDataMap: {},
                },
                (kind) =>
                    start(
                        sidebarItemMocks.sidebarNestedDatabaseItemProps.at(-1) as Handlers,
                        kind,
                        'public',
                        'shop',
                    ),
            ],
            [
                'context menu',
                {},
                (kind) => {
                    const item = sidebarItemMocks.sidebarTableItemProps.at(-1) as Handlers;
                    const name = kind === 'index' ? 'idx_orders' : 'fk_orders_customer';
                    act(() => {
                        item.onContextMenu(
                            {preventDefault: () => undefined, clientX: 1, clientY: 1},
                            kind,
                            name,
                            name,
                            {tableName: 'orders'},
                        );
                    });
                    fireEvent.click(
                        screen.getByText(
                            kind === 'index' ? 'sidebar.deleteIndex' : 'sidebar.deleteFk',
                        ),
                    );
                },
            ],
        ];
        const drops = layouts.flatMap(([layout, state, startDrop]) =>
            (['index', 'foreign_key'] as const).map(
                (kind) => [layout, kind, state, startDrop] as const,
            ),
        );

        beforeEach(() => {
            for (const props of Object.values(sidebarItemMocks)) props.length = 0;
        });

        it.each(drops)(
            '%s, a dropped %s: empties them for its connection when the explorer has moved on',
            async (_layout, kind, state, startDrop) => {
                const command = kind === 'index' ? 'drop_index_action' : 'drop_foreign_key_action';
                let finishDrop: () => void = () => undefined;
                platformConfirm.mockResolvedValue(true);
                vi.mocked(invoke).mockImplementation((called) =>
                    called === command
                        ? new Promise<void>((resolve) => {
                              finishDrop = resolve;
                          })
                        : Promise.resolve(undefined),
                );
                vi.mocked(useDatabase).mockReturnValue({
                    ...databaseState,
                    ...state,
                } as unknown as ReturnType<typeof useDatabase>);
                const {rerender} = renderSidebar();

                startDrop(kind);
                await waitFor(() =>
                    expect(
                        vi.mocked(invoke).mock.calls.find(([called]) => called === command)?.[1],
                    ).toMatchObject({connectionId: 'c1', table: 'orders'}),
                );
                expect(clearAutocompleteCache).not.toHaveBeenCalled();

                // The explorer moves to `c2` before the driver answers for `c1`.
                vi.mocked(useDatabase).mockReturnValue({
                    ...databaseState,
                    ...state,
                    activeConnectionId: 'c2',
                    connectionDataMap: {c2: {}},
                } as unknown as ReturnType<typeof useDatabase>);
                rerender(sidebar());
                expect(clearAutocompleteCache).not.toHaveBeenCalled();

                await act(async () => {
                    finishDrop();
                });
                await waitFor(() => expect(clearAutocompleteCache).toHaveBeenCalled());
                expect(clearAutocompleteCache).toHaveBeenCalledWith('c1');
                expect(clearAutocompleteCache).not.toHaveBeenCalledWith('c2');
            },
        );

        it('empties them once for a drop that finds the explorer where it was', async () => {
            platformConfirm.mockResolvedValue(true);
            vi.mocked(invoke).mockResolvedValue(undefined);
            renderSidebar();

            await act(async () => {
                await drop(
                    sidebarItemMocks.sidebarTableItemProps.at(-1) as Handlers,
                    'foreign_key',
                );
            });

            await waitFor(() => expect(clearAutocompleteCache).toHaveBeenCalledTimes(1));
            expect(clearAutocompleteCache).toHaveBeenCalledWith('c1');
        });

        // The dialogs and the refresh after a new table have no red state on
        // `main`: they pin that each of these still empties the caches.
        it.each([
            [
                'a column added',
                () =>
                    (sidebarItemMocks.sidebarTableItemProps.at(-1) as Handlers).onAddColumn(
                        'orders',
                    ),
                'modify-column-success',
            ],
            [
                'an index created',
                () =>
                    (sidebarItemMocks.sidebarTableItemProps.at(-1) as Handlers).onAddIndex(
                        'orders',
                    ),
                'create-index-success',
            ],
            [
                'a table created',
                () => fireEvent.click(screen.getByTitle('Create New Table')),
                'create-table-success',
            ],
        ])('empties them after %s', async (_change, open, success) => {
            renderSidebar();
            act(() => {
                open();
            });
            fireEvent.click(await screen.findByText(success));

            await waitFor(() => expect(clearAutocompleteCache).toHaveBeenCalledTimes(1));
            expect(clearAutocompleteCache).toHaveBeenCalledWith('c1');
        });

        it("leaves another connection's `schema-changed` to the provider", async () => {
            sidebarEvents.schemaChanged.clear();
            vi.mocked(useDatabase).mockReturnValue({
                ...databaseState,
                activeConnectionId: 'c2',
                connectionDataMap: {c2: {}},
            } as unknown as ReturnType<typeof useDatabase>);
            renderSidebar();
            const version = () =>
                sidebarItemMocks.sidebarTableItemProps.at(-1)?.schemaVersion as number;
            const before = version();

            await act(async () => {
                sidebarEvents.schemaChanged.forEach((handler) => handler({connectionId: 'c1'}));
            });

            // Expanded tables still read again; the caches of `c1` are the
            // provider's to empty, and those of `c2` did not change.
            expect(version()).toBe(before + 1);
            expect(clearAutocompleteCache).not.toHaveBeenCalled();
        });
    });

    describe('Import from Clipboard', () => {
        const refreshTables = vi.fn();
        const refreshSchemaData = vi.fn();
        const refreshDatabaseData = vi.fn();

        const importFromClipboard = (state: Record<string, unknown>) => {
            vi.mocked(useDatabase).mockReturnValue({
                ...databaseState,
                refreshTables,
                refreshSchemaData,
                refreshDatabaseData,
                ...state,
            } as unknown as ReturnType<typeof useDatabase>);
            renderSidebar();
            act(() => {
                window.dispatchEvent(new Event('tabularis:paste-import'));
            });
            // Count only the refreshes the finished import triggers.
            for (const refresh of [refreshTables, refreshSchemaData, refreshDatabaseData])
                refresh.mockClear();
            fireEvent.click(screen.getByText('clipboard-import-success'));
        };

        it('refreshes the active schema in the schema layout', async () => {
            importFromClipboard({
                activeCapabilities: {schemas: true},
                activeSchema: 'public',
                schemas: ['public', 'sales'],
            });

            expect(screen.getByText('clipboard-import-schema:active')).toBeInTheDocument();
            await waitFor(() => expect(refreshSchemaData).toHaveBeenCalledWith('public'));
            expect(refreshTables).not.toHaveBeenCalled();
        });

        it('imports into the schema of the table it was opened from', async () => {
            vi.mocked(useDatabase).mockReturnValue({
                ...databaseState,
                refreshTables,
                refreshSchemaData,
                refreshDatabaseData,
                activeCapabilities: {schemas: true},
                activeSchema: 'public',
                schemas: ['public', 'sales'],
                selectedSchemas: ['sales'],
                schemaDataMap: {
                    sales: {
                        tables: [{name: 'sales_orders'}],
                        views: [],
                        routines: [],
                        triggers: [],
                        isLoaded: true,
                        isLoading: false,
                    },
                },
            } as unknown as ReturnType<typeof useDatabase>);
            renderSidebar();

            fireEvent.click(screen.getByText('sales'));
            fireEvent.contextMenu(screen.getByText('sales_orders'));
            fireEvent.click(screen.getByText('clipboardImport.contextMenuLabel'));
            expect(screen.getByText('clipboard-import-schema:sales')).toBeInTheDocument();

            for (const refresh of [refreshTables, refreshSchemaData, refreshDatabaseData])
                refresh.mockClear();
            fireEvent.click(screen.getByText('clipboard-import-success'));
            await waitFor(() => expect(refreshSchemaData).toHaveBeenCalledWith('sales'));
            expect(refreshSchemaData).not.toHaveBeenCalledWith('public');
        });

        it('refreshes the active database in the multi-database layout', async () => {
            importFromClipboard({
                activeDriver: 'mysql',
                activeCapabilities: {schemas: false, file_based: false},
                activeSchema: 'tabularis_demo',
                selectedDatabases: ['tabularis_demo', 'analytics'],
                loadDatabaseData: vi.fn(),
            });

            await waitFor(() => expect(refreshDatabaseData).toHaveBeenCalledWith('tabularis_demo'));
            expect(refreshTables).not.toHaveBeenCalled();
        });

        it('offers the databases when no database is open in the multi-database layout', () => {
            importFromClipboard({
                activeDriver: 'mysql',
                activeCapabilities: {schemas: false, file_based: false},
                activeSchema: null,
                selectedDatabases: ['tabularis_demo', 'analytics'],
                loadDatabaseData: vi.fn(),
            });

            expect(
                screen.getByText('clipboard-import-databases:tabularis_demo,analytics'),
            ).toBeInTheDocument();
        });

        it('refreshes the database chosen in the dialog', async () => {
            importFromClipboard({
                activeDriver: 'mysql',
                activeCapabilities: {schemas: false, file_based: false},
                activeSchema: null,
                selectedDatabases: ['tabularis_demo', 'analytics'],
                loadDatabaseData: vi.fn(),
            });
            for (const refresh of [refreshTables, refreshSchemaData, refreshDatabaseData])
                refresh.mockClear();
            fireEvent.click(screen.getByText('clipboard-import-success-analytics'));

            await waitFor(() => expect(refreshDatabaseData).toHaveBeenCalledWith('analytics'));
            expect(refreshTables).not.toHaveBeenCalled();
        });

        it('offers no databases in the flat layout', () => {
            importFromClipboard({});

            expect(screen.getByText('clipboard-import-databases:none')).toBeInTheDocument();
        });

        it('refreshes the table list in the flat layout', async () => {
            importFromClipboard({});

            await waitFor(() => expect(refreshTables).toHaveBeenCalledTimes(1));
        });

        it('keeps the dialog on its success message until it is closed', () => {
            importFromClipboard({});

            expect(screen.getByText('clipboard-import-success')).toBeInTheDocument();
            fireEvent.click(screen.getByText('clipboard-import-close'));
            expect(screen.queryByText('clipboard-import-success')).not.toBeInTheDocument();
        });
    });

    it('disables table actions that require an active connection', () => {
        databaseState.activeConnectionId = null;

        openContextMenuOn('orders');

        expect(screen.getByRole('button', {name: 'sidebar.viewSchema'})).toBeDisabled();
        expect(screen.getByRole('button', {name: 'sidebar.generateSQL'})).toBeDisabled();
    });

    it('offers Export table to SQL on tables and opens its dialog', () => {
        openContextMenuOn('orders');

        fireEvent.click(screen.getByRole('button', {name: 'tableTransfer.exportMenu'}));

        expect(screen.getByText('tableTransfer.exportTitle')).toBeInTheDocument();
        expect(screen.getByText('orders', {selector: 'div[title="orders"]'})).toBeInTheDocument();
    });

    it('hides Export table to SQL for drivers that opt out', () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...databaseState,
            activeCapabilities: {...databaseState.activeCapabilities, table_export: false},
        } as unknown as ReturnType<typeof useDatabase>);

        openContextMenuOn('orders');

        expect(
            screen.queryByRole('button', {name: 'tableTransfer.exportMenu'}),
        ).not.toBeInTheDocument();
    });

    it('offers the selected table to the command palette and opens its dialog', () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...databaseState,
            activeTable: 'orders',
            activeDatabaseName: 'shop',
        } as unknown as ReturnType<typeof useDatabase>);
        renderSidebar();

        const commands = tableTransferCommandStore.get('c1');
        expect(commands?.exportTable?.description).toBe('shop.orders');
        expect(commands?.importTable?.description).toBe('shop');
        act(() => commands?.exportTable?.run());

        expect(screen.getByText('tableTransfer.exportTitle')).toBeInTheDocument();
        expect(screen.getByText('orders', {selector: 'div[title="orders"]'})).toBeInTheDocument();
    });

    it('offers no palette table transfer commands for drivers that opt out', () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...databaseState,
            activeTable: 'orders',
            activeCapabilities: {
                ...databaseState.activeCapabilities,
                table_export: false,
                table_import: false,
            },
        } as unknown as ReturnType<typeof useDatabase>);
        renderSidebar();

        expect(tableTransferCommandStore.get('c1')).toEqual({
            exportTable: undefined,
            importTable: undefined,
        });
    });

    it('disables trigger definition without trigger metadata', () => {
        databaseState.triggers = [
            {
                name: 'orphan_trigger',
                event: 'INSERT',
                timing: 'AFTER',
            } as typeof trigger,
        ];
        renderSidebar();
        fireEvent.click(screen.getByText('sidebar.triggers (1)'));
        fireEvent.contextMenu(screen.getByText('orphan_trigger'));

        expect(
            screen.getByRole('button', {
                name: 'sidebar.viewTriggerDefinition',
            }),
        ).toBeDisabled();
    });

    describe('pinned objects (#1306)', () => {
        const pinnedGroup = () => screen.queryByRole('group', {name: 'sidebar.pinned'});

        beforeEach(() => uiStateStore.reset());
        afterEach(() => uiStateStore.reset());

        it('context menu — pin lists the table in a Pinned group and unpin removes it', () => {
            openContextMenuOn('orders');
            fireEvent.click(screen.getByText('sidebar.pin'));

            expect(within(pinnedGroup()!).getByText('orders')).toBeInTheDocument();
            expect(screen.getAllByText('orders')).toHaveLength(2);
            expect(uiStateStore.get(UI_STATE_KEYS.explorerPins.key, null)).toEqual({
                c1: {'[null,null]': [{kind: 'table', name: 'orders'}]},
            });

            fireEvent.contextMenu(within(pinnedGroup()!).getByText('orders'));
            fireEvent.click(screen.getByText('sidebar.unpin'));
            expect(pinnedGroup()).toBeNull();
            expect(uiStateStore.get(UI_STATE_KEYS.explorerPins.key, null)).toEqual({});
        });

        it('context menu — pins a view', () => {
            openContextMenuOn('active_orders');
            fireEvent.click(screen.getByText('sidebar.pin'));
            expect(within(pinnedGroup()!).getByText('active_orders')).toBeInTheDocument();
        });

        it('opens a pinned table like its regular item', () => {
            uiStateStore.set(UI_STATE_KEYS.explorerPins.key, {
                c1: {'[null,null]': [{kind: 'table', name: 'orders'}]},
            });
            renderSidebar();
            fireEvent.doubleClick(within(pinnedGroup()!).getByText('orders'));
            expect(objectNavigation.open).toHaveBeenCalledWith('orders', undefined);
        });

        it('disables pinning without an active connection', () => {
            databaseState.activeConnectionId = null;
            openContextMenuOn('orders');
            expect(screen.getByRole('button', {name: 'sidebar.pin'})).toBeDisabled();
        });
    });
});

describe('ExplorerSidebar — capabilities threading (issue #614)', () => {
    const databaseState = {
        activeConnectionId: 'c1' as string | null,
        activeDriver: 'postgresql',
        activeCapabilities: {sql_dialect: 'postgres', identifier_quote: '"'},
        activeTable: null,
        setActiveTable: vi.fn(),
        tables: [{name: 'orders'}],
        views: [{name: 'active_orders'}],
        routines: [],
        triggers: [],
        schemas: [] as string[],
        connectionDataMap: {c1: {}},
        schemaDataMap: {},
        databaseDataMap: {},
        selectedSchemas: [] as string[],
        selectedDatabases: [] as string[],
        connections: [],
        isLoadingTables: false,
        isLoadingSchemas: false,
        connect: vi.fn(),
    };

    beforeEach(() => {
        vi.clearAllMocks();
        sidebarItemMocks.sidebarTableItemProps.length = 0;
        sidebarItemMocks.sidebarViewItemProps.length = 0;

        vi.mocked(useDatabaseObjectNavigation).mockReturnValue({
            open: vi.fn(),
            count: vi.fn(),
            newConsole: vi.fn(),
            openRoutineDefinition: vi.fn(),
            openTriggerDefinition: vi.fn(),
            openDefinition: vi.fn(),
        } as unknown as ReturnType<typeof useDatabaseObjectNavigation>);

        vi.mocked(useDatabase).mockReturnValue(
            databaseState as unknown as ReturnType<typeof useDatabase>,
        );

        vi.mocked(useSavedQueries).mockReturnValue({
            queries: [],
            folders: [],
            deleteQuery: vi.fn(),
            getQueryVersions: vi.fn(),
            restoreQueryVersion: vi.fn(),
            updateQuery: vi.fn(),
            saveQuery: vi.fn(),
        } as unknown as ReturnType<typeof useSavedQueries>);

        vi.mocked(useQueryHistory).mockReturnValue({
            entries: [],
            isLoading: false,
            deleteEntry: vi.fn(),
            clearHistory: vi.fn(),
            recoveryNotice: null,
            dismissRecoveryNotice: vi.fn(),
        } as unknown as ReturnType<typeof useQueryHistory>);

        vi.mocked(useAlert).mockReturnValue({
            showAlert: vi.fn(),
        } as unknown as ReturnType<typeof useAlert>);

        vi.mocked(useDrivers).mockReturnValue({
            allDrivers: [],
        } as unknown as ReturnType<typeof useDrivers>);

        vi.mocked(useEditor).mockReturnValue({
            tabs: [],
            openNotebook: vi.fn(),
            updateTab: vi.fn(),
            closeTab: vi.fn(),
        } as unknown as ReturnType<typeof useEditor>);

        vi.mocked(useSettings).mockReturnValue({
            settings: {displayTimezone: 'auto'},
        } as unknown as ReturnType<typeof useSettings>);

        vi.mocked(useConnectionLayoutContext).mockReturnValue({
            splitView: {connectionIds: []},
            isSplitVisible: false,
            explorerConnectionId: null,
            setExplorerConnectionId: vi.fn(),
        } as unknown as ReturnType<typeof useConnectionLayoutContext>);
    });

    it('passes activeCapabilities through to SidebarTableItem, not just the driver id', () => {
        renderSidebar();
        expect(sidebarItemMocks.sidebarTableItemProps).toHaveLength(1);
        expect(sidebarItemMocks.sidebarTableItemProps[0].capabilities).toBe(
            databaseState.activeCapabilities,
        );
    });

    it('passes activeCapabilities through to SidebarViewItem, not just the driver id', () => {
        renderSidebar();
        expect(sidebarItemMocks.sidebarViewItemProps).toHaveLength(1);
        expect(sidebarItemMocks.sidebarViewItemProps[0].capabilities).toBe(
            databaseState.activeCapabilities,
        );
    });

    it('re-reads expanded tables when DDL from a console changes the schema (#1787)', async () => {
        sidebarEvents.schemaChanged.clear();
        renderSidebar();
        const latestVersion = () =>
            sidebarItemMocks.sidebarTableItemProps.at(-1)?.schemaVersion as number;
        const before = latestVersion();
        expect(sidebarEvents.schemaChanged.size).toBe(1);

        await act(async () => {
            sidebarEvents.schemaChanged.forEach((handler) => handler({connectionId: 'c1'}));
        });

        expect(latestVersion()).toBe(before + 1);
    });

    it('stops listening for schema changes when it unmounts', () => {
        sidebarEvents.schemaChanged.clear();
        const {unmount} = renderSidebar();
        expect(sidebarEvents.schemaChanged.size).toBe(1);
        unmount();
        return waitFor(() => expect(sidebarEvents.schemaChanged.size).toBe(0));
    });
    it.each([true, false])('reports index name copy success: %s', async (succeeds) => {
        const showAlert = vi.fn();
        vi.mocked(useAlert).mockReturnValue({showAlert} as unknown as ReturnType<typeof useAlert>);
        const writeText = succeeds
            ? vi.fn().mockResolvedValue(undefined)
            : vi.fn().mockRejectedValue(new Error('Clipboard blocked'));
        Object.defineProperty(navigator, 'clipboard', {value: {writeText}, configurable: true});
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'get_indexes'
                ? [
                      {
                          name: 'orders_idx',
                          column_name: 'customer_id',
                          is_unique: true,
                          is_primary: false,
                      },
                  ]
                : [],
        );
        renderSidebar();
        const table = screen.getByText('orders').closest('[data-table-name]')!;
        fireEvent.click(table.querySelector('button')!);
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'get_indexes',
                expect.objectContaining({tableName: 'orders'}),
            ),
        );
        fireEvent.click(screen.getByText('sidebar.indexes'));
        fireEvent.contextMenu(await screen.findByText('orders_idx', {exact: false}));
        fireEvent.click(screen.getByText('sidebar.copyName'));
        await waitFor(() => expect(writeText).toHaveBeenCalledWith('orders_idx'));
        await waitFor(() =>
            expect(showAlert).toHaveBeenCalledWith(succeeds ? 'common.copied' : 'common.error', {
                kind: succeeds ? 'info' : 'error',
            }),
        );
    });

    it.each(['index', 'foreign_key'] as const)(
        'opens %s details from the menu for a read-only plugin using capabilities',
        async (kind) => {
            const capabilities = {
                ...databaseState.activeCapabilities,
                readonly: true,
                manage_tables: false,
            };
            vi.mocked(useDatabase).mockReturnValue({
                ...databaseState,
                activeCapabilities: capabilities,
            } as unknown as ReturnType<typeof useDatabase>);
            vi.mocked(invoke).mockImplementation(async (command) => {
                if (command === 'get_indexes')
                    return [
                        {
                            name: 'orders_idx',
                            column_name: 'customer_id',
                            is_unique: true,
                            is_primary: false,
                        },
                    ];
                if (command === 'get_foreign_keys')
                    return [
                        {
                            name: 'orders_fk',
                            column_name: 'customer_id',
                            ref_table: 'customers',
                            ref_column: 'id',
                            on_delete: 'CASCADE',
                        },
                    ];
                if (command === 'get_create_index_sql')
                    return ['CREATE UNIQUE INDEX "orders_idx" ON "orders" ("customer_id")'];
                if (command === 'get_create_foreign_key_sql')
                    return [
                        'ALTER TABLE "orders" ADD CONSTRAINT "orders_fk" FOREIGN KEY ("customer_id") REFERENCES "customers" ("id")',
                    ];
                return [];
            });
            renderSidebar();
            const table = screen.getByText('orders').closest('[data-table-name]')!;
            fireEvent.click(table.querySelector('button')!);
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith(
                    'get_indexes',
                    expect.objectContaining({connectionId: 'c1', tableName: 'orders'}),
                ),
            );
            if (kind === 'index') {
                fireEvent.click(screen.getByText('sidebar.indexes'));
            } else {
                fireEvent.click(screen.getByText('sidebar.foreignKeys').parentElement!);
            }
            const name = kind === 'index' ? 'orders_idx' : 'orders_fk';
            fireEvent.contextMenu(await screen.findByText(name, {exact: false}));
            expect(
                screen.queryByText(kind === 'index' ? 'sidebar.deleteIndex' : 'sidebar.deleteFk'),
            ).not.toBeInTheDocument();
            fireEvent.click(screen.getByText('objectDetails.viewDetails'));
            expect(screen.getByRole('dialog')).toHaveTextContent(name);
            expect(screen.getByRole('dialog')).toHaveTextContent('1. customer_id');
            await screen.findByRole('button', {
                name: kind === 'index' ? 'objectDetails.copyCreate' : 'objectDetails.copyAlter',
            });
            expect(invoke).toHaveBeenCalledWith(
                kind === 'index' ? 'get_create_index_sql' : 'get_create_foreign_key_sql',
                expect.objectContaining({connectionId: 'c1', table: 'orders'}),
            );
            expect(
                invoke.mock.calls.every(
                    ([command]) =>
                        !String(command).includes('execute') && !String(command).includes('drop_'),
                ),
            ).toBe(true);
        },
    );
});

describe('ExplorerSidebar — saved query actions', () => {
    const sql = 'DELETE FROM audit_log WHERE archived = true';
    const savedQuery = {
        id: 'q1',
        name: 'Cleanup',
        sql,
        connection_id: 'c1',
        database: 'analytics',
        created_at: null,
        updated_at: null,
    };
    const saveQuery = vi.fn();
    const writeText = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        saveQuery.mockReset().mockResolvedValue(undefined);
        writeText.mockReset().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', {
            value: {writeText},
            configurable: true,
        });

        vi.mocked(useDatabase).mockReturnValue({
            activeConnectionId: 'c1',
            activeDriver: 'postgres',
            activeCapabilities: {schemas: false},
            activeTable: null,
            tables: [],
            views: [],
            routines: [],
            triggers: [],
            schemas: [],
            connectionDataMap: {c1: {}},
            schemaDataMap: {},
            databaseDataMap: {},
            nestedDatabaseDataMap: {},
            selectedSchemas: [],
            selectedDatabases: [],
            connections: [],
            isLoadingTables: false,
            isLoadingSchemas: false,
        } as unknown as ReturnType<typeof useDatabase>);
        vi.mocked(useSavedQueries).mockReturnValue({
            queries: [savedQuery],
            folders: [],
            saveQuery,
            deleteQuery: vi.fn(),
            getQueryVersions: vi.fn(),
            restoreQueryVersion: vi.fn(),
            updateQuery: vi.fn(),
        } as unknown as ReturnType<typeof useSavedQueries>);
        vi.mocked(useQueryHistory).mockReturnValue({
            entries: [],
            isLoading: false,
            deleteEntry: vi.fn(),
            clearHistory: vi.fn(),
            recoveryNotice: null,
            dismissRecoveryNotice: vi.fn(),
        } as unknown as ReturnType<typeof useQueryHistory>);
        vi.mocked(useAlert).mockReturnValue({
            showAlert: vi.fn(),
        } as unknown as ReturnType<typeof useAlert>);
        vi.mocked(useDrivers).mockReturnValue({
            allDrivers: [],
        } as unknown as ReturnType<typeof useDrivers>);
        vi.mocked(useEditor).mockReturnValue({
            tabs: [],
            openNotebook: vi.fn(),
            updateTab: vi.fn(),
            closeTab: vi.fn(),
            addTab: vi.fn(),
            setActiveTabId: vi.fn(),
        } as unknown as ReturnType<typeof useEditor>);
        vi.mocked(useSettings).mockReturnValue({
            settings: {displayTimezone: 'auto'},
        } as unknown as ReturnType<typeof useSettings>);
        vi.mocked(useConnectionLayoutContext).mockReturnValue({
            splitView: {connectionIds: []},
            isSplitVisible: false,
            explorerConnectionId: null,
            setExplorerConnectionId: vi.fn(),
        } as unknown as ReturnType<typeof useConnectionLayoutContext>);
        vi.mocked(useDatabaseObjectNavigation).mockReturnValue({
            open: vi.fn(),
            count: vi.fn(),
            newConsole: vi.fn(),
            openRoutineDefinition: vi.fn(),
            openTriggerDefinition: vi.fn(),
            openDefinition: vi.fn(),
        } as unknown as ReturnType<typeof useDatabaseObjectNavigation>);
    });

    const renderFavorites = () => {
        render(
            <ExplorerSidebar
                sidebarWidth={280}
                startResize={vi.fn()}
                onCollapse={vi.fn()}
                sidebarTab="favorites"
                onSidebarTabChange={vi.fn()}
            />,
        );
    };

    const openSavedQueryMenu = () => {
        renderFavorites();
        fireEvent.contextMenu(screen.getByText('Cleanup'));
    };

    it('opens saved SQL for editing without running it and keeps its database', () => {
        openSavedQueryMenu();
        fireEvent.click(screen.getByText('sidebar.openInEditor'));

        expect(openEditor).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                kind: 'console',
                initialQuery: sql,
                queryName: 'Cleanup',
                preventAutoRun: true,
                database: 'analytics',
                targetConnectionId: 'c1',
            }),
        );
        expect(saveQuery).not.toHaveBeenCalled();
    });

    it('copies the exact SQL and shows a success toast', async () => {
        openSavedQueryMenu();
        fireEvent.click(screen.getByText('sidebar.copyQuery'));

        await waitFor(() => expect(writeText).toHaveBeenCalledWith(sql));
        await waitFor(() =>
            expect(toastSpy).toHaveBeenCalledWith('common.copied', {kind: 'success'}),
        );
    });

    it('shows a failure toast when clipboard write fails', async () => {
        writeText.mockRejectedValueOnce(new Error('Clipboard blocked'));
        openSavedQueryMenu();
        fireEvent.click(screen.getByText('sidebar.copyQuery'));

        await waitFor(() =>
            expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('Clipboard blocked'), {
                kind: 'error',
            }),
        );
    });

    it('duplicates saved SQL and its database without changing the original', async () => {
        openSavedQueryMenu();
        fireEvent.click(screen.getByText('connections.duplicate'));

        await waitFor(() =>
            expect(saveQuery).toHaveBeenCalledWith('Cleanup (copy)', sql, 'analytics'),
        );
        expect(openEditor).not.toHaveBeenCalled();
    });

    it('reports a failed duplicate without claiming success', async () => {
        saveQuery.mockRejectedValueOnce(new Error('Save failed'));
        openSavedQueryMenu();
        fireEvent.click(screen.getByText('connections.duplicate'));

        await waitFor(() =>
            expect(toastSpy).toHaveBeenCalledWith(expect.stringContaining('Save failed'), {
                kind: 'error',
            }),
        );
    });

    it('runs favorites from the saved database on double-click and Enter', () => {
        renderFavorites();
        const favorite = screen.getByText('Cleanup').closest('button');
        expect(favorite).not.toBeNull();

        fireEvent.doubleClick(favorite!);
        fireEvent.keyDown(favorite!, {key: 'Enter'});

        expect(openEditor).toHaveBeenCalledTimes(2);
        for (const [, request] of vi.mocked(openEditor).mock.calls) {
            expect(request).toMatchObject({
                kind: 'console',
                initialQuery: sql,
                queryName: 'Cleanup',
                preventAutoRun: false,
                database: 'analytics',
                targetConnectionId: 'c1',
            });
            expect(request.schema).toBeUndefined();
        }
    });

    it('drops a legacy schema name stored in database for schema-based connections (#242)', () => {
        const database = useDatabase();
        vi.mocked(useDatabase).mockReturnValue({
            ...database,
            activeCapabilities: {schemas: true},
            activeDatabaseName: 'app_db',
            activeSchema: 'public',
            schemas: ['public'],
        } as unknown as ReturnType<typeof useDatabase>);
        vi.mocked(useSavedQueries).mockReturnValue({
            queries: [{...savedQuery, database: 'public'}],
            folders: [],
            saveQuery,
            deleteQuery: vi.fn(),
            getQueryVersions: vi.fn(),
            restoreQueryVersion: vi.fn(),
            updateQuery: vi.fn(),
        } as unknown as ReturnType<typeof useSavedQueries>);

        renderFavorites();
        fireEvent.doubleClick(screen.getByText('Cleanup').closest('button')!);

        expect(openEditor).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                kind: 'console',
                initialQuery: sql,
                queryName: 'Cleanup',
                preventAutoRun: false,
                database: undefined,
                targetConnectionId: 'c1',
            }),
        );
    });

    describe('folders', () => {
        const folderRef = {id: 'f1', connection_id: 'c1', name: 'Reports', created_at: null};
        const filed = {
            ...savedQuery,
            id: 'q2',
            name: 'Monthly',
            sql: 'SELECT 1 AS monthly',
            folder_id: 'f1',
        };
        const createFolder = vi.fn();
        const deleteFolder = vi.fn();
        const renameFolder = vi.fn();
        const moveQuery = vi.fn();

        const renderWithFolders = (
            queries: unknown[] = [savedQuery, filed],
            folders: unknown[] = [folderRef],
        ) => {
            vi.mocked(useSavedQueries).mockReturnValue({
                queries,
                folders,
                saveQuery,
                deleteQuery: vi.fn(),
                getQueryVersions: vi.fn(),
                restoreQueryVersion: vi.fn(),
                updateQuery: vi.fn(),
                createFolder,
                renameFolder,
                deleteFolder,
                moveQuery,
            } as unknown as ReturnType<typeof useSavedQueries>);
            renderFavorites();
        };

        beforeEach(() => {
            createFolder.mockReset().mockResolvedValue(undefined);
            deleteFolder.mockReset().mockResolvedValue(undefined);
            renameFolder.mockReset().mockResolvedValue(undefined);
            moveQuery.mockReset().mockResolvedValue(undefined);
        });

        it('keeps the flat unfiled list when there are no folders', () => {
            renderWithFolders([savedQuery], []);
            expect(screen.getByText('Cleanup')).toBeTruthy();
            expect(screen.queryByText('sidebar.unfiled')).toBeNull();
            expect(screen.getByLabelText('sidebar.newFolder')).toBeTruthy();
        });

        it('groups queries under their folder and leaves the rest unfiled', () => {
            renderWithFolders();
            const header = screen.getByRole('button', {name: /^Reports/, expanded: true});
            expect(header.textContent).toContain('1');
            expect(screen.getByText('Monthly')).toBeTruthy();
            expect(screen.getByText('sidebar.unfiled')).toBeTruthy();
            expect(screen.getByText('Cleanup')).toBeTruthy();
        });

        it('allows exporting only queries owned by the active connection', () => {
            renderWithFolders();
            expect(screen.getByLabelText('sidebar.exportAllQueries')).toBeEnabled();
            expect(screen.getByLabelText('sidebar.exportFolder: Reports')).toBeEnabled();
        });

        it('blocks both export actions while the previous connection’s queries are still visible', () => {
            const database = useDatabase();
            vi.mocked(useDatabase).mockReturnValue({
                ...database,
                activeConnectionId: 'other',
                activeCapabilities: {...database.activeCapabilities, sql_dialect: 'mysql'},
                connectionDataMap: {...database.connectionDataMap, other: {}},
            } as ReturnType<typeof useDatabase>);
            renderWithFolders();
            expect(screen.getByText('Monthly')).toBeInTheDocument();
            expect(screen.getByLabelText('sidebar.exportAllQueries')).toBeDisabled();
            expect(screen.getByLabelText('sidebar.exportFolder: Reports')).toBeDisabled();
        });

        it('collapses and expands a folder', () => {
            renderWithFolders();
            fireEvent.click(screen.getByRole('button', {name: /^Reports/, expanded: true}));
            expect(screen.queryByText('Monthly')).toBeNull();
            fireEvent.click(screen.getByRole('button', {name: /^Reports/, expanded: false}));
            expect(screen.getByText('Monthly')).toBeTruthy();
        });

        it('shows a folder that only exists as an empty folder', () => {
            renderWithFolders([], [folderRef]);
            expect(screen.getByRole('button', {name: /^Reports/})).toBeTruthy();
            expect(screen.queryByText('sidebar.noSavedQueries')).toBeNull();
        });

        it('treats a query pointing at a missing folder as unfiled', () => {
            renderWithFolders([{...savedQuery, folder_id: 'gone'}], [folderRef]);
            expect(screen.getByText('Cleanup')).toBeTruthy();
        });

        it("searches across folders and shows each result's location", () => {
            renderWithFolders();
            fireEvent.change(screen.getByPlaceholderText('sidebar.searchFavorites'), {
                target: {value: 'select 1'},
            });
            expect(screen.getByText('Monthly')).toBeTruthy();
            expect(screen.queryByText('Cleanup')).toBeNull();
            expect(screen.getAllByText('Reports').length).toBe(1);

            fireEvent.change(screen.getByPlaceholderText('sidebar.searchFavorites'), {
                target: {value: 'audit'},
            });
            expect(screen.getByText('Cleanup')).toBeTruthy();
            expect(screen.getByText('sidebar.unfiled')).toBeTruthy();
        });

        it('refuses to delete a non-empty folder and explains why', () => {
            renderWithFolders();
            fireEvent.click(screen.getByLabelText('sidebar.deleteFolder: Reports'));
            expect(toastSpy).toHaveBeenCalledWith('sidebar.folderNotEmpty', {kind: 'error'});
            expect(screen.queryByText('sidebar.confirmDeleteFolder')).toBeNull();
            expect(deleteFolder).not.toHaveBeenCalled();
        });

        it('deletes an empty folder after confirmation', async () => {
            renderWithFolders([savedQuery], [folderRef]);
            fireEvent.click(screen.getByLabelText('sidebar.deleteFolder: Reports'));
            expect(deleteFolder).not.toHaveBeenCalled();
            expect(screen.getByText('sidebar.confirmDeleteFolder')).toBeTruthy();
            fireEvent.click(screen.getByRole('button', {name: 'common.delete'}));
            await waitFor(() => expect(deleteFolder).toHaveBeenCalledWith('f1'));
        });

        it('creates a folder from the name dialog and validates the name first', async () => {
            renderWithFolders();
            fireEvent.click(screen.getByLabelText('sidebar.newFolder'));
            const input = screen.getByLabelText('sidebar.folderName');

            fireEvent.change(input, {target: {value: '   '}});
            fireEvent.click(screen.getByText('sidebar.createFolderAction'));
            expect(screen.getByRole('alert').textContent).toBe('sidebar.folderNameEmpty');
            expect(createFolder).not.toHaveBeenCalled();

            fireEvent.change(input, {target: {value: 'reports'}});
            fireEvent.click(screen.getByText('sidebar.createFolderAction'));
            expect(screen.getByRole('alert').textContent).toBe('sidebar.folderNameDuplicate');

            fireEvent.change(input, {target: {value: '  Ops  '}});
            fireEvent.click(screen.getByText('sidebar.createFolderAction'));
            await waitFor(() => expect(createFolder).toHaveBeenCalledWith('Ops'));
        });

        it('renames a folder, prefilling the dialog and showing backend errors', async () => {
            renameFolder.mockRejectedValueOnce(new Error('Folder not found'));
            renderWithFolders();
            fireEvent.click(screen.getByLabelText('sidebar.renameFolder: Reports'));
            const input = screen.getByLabelText('sidebar.folderName') as HTMLInputElement;
            expect(input.value).toBe('Reports');

            fireEvent.change(input, {target: {value: 'Ops'}});
            fireEvent.click(screen.getByText('sidebar.renameFolderAction'));
            await waitFor(() =>
                expect(screen.getByRole('alert').textContent).toContain('Folder not found'),
            );
            expect(renameFolder).toHaveBeenCalledWith('f1', 'Ops');

            fireEvent.click(screen.getByText('sidebar.renameFolderAction'));
            await waitFor(() => expect(renameFolder).toHaveBeenCalledTimes(2));
        });

        it('titles the delete-folder confirmation for folders, not queries', () => {
            renderWithFolders([savedQuery], [folderRef]);
            fireEvent.click(screen.getByLabelText('sidebar.deleteFolder: Reports'));
            expect(screen.getByText('sidebar.confirmDeleteFolderTitle')).toBeTruthy();
            expect(screen.queryByText('sidebar.confirmDeleteTitle')).toBeNull();
        });

        it('starts the folder dialog fresh each time it opens', () => {
            renderWithFolders();
            fireEvent.click(screen.getByLabelText('sidebar.newFolder'));
            fireEvent.change(screen.getByLabelText('sidebar.folderName'), {
                target: {value: 'Draft'},
            });
            fireEvent.click(screen.getByText('common.cancel'));

            fireEvent.click(screen.getByLabelText('sidebar.newFolder'));
            expect((screen.getByLabelText('sidebar.folderName') as HTMLInputElement).value).toBe(
                '',
            );
            expect(screen.queryByRole('alert')).toBeNull();
        });

        it("shows the backend's message when creating a folder fails", async () => {
            createFolder.mockRejectedValueOnce(
                new Error('The saved query folders file is unreadable.'),
            );
            renderWithFolders();
            fireEvent.click(screen.getByLabelText('sidebar.newFolder'));
            fireEvent.change(screen.getByLabelText('sidebar.folderName'), {target: {value: 'Ops'}});
            fireEvent.click(screen.getByText('sidebar.createFolderAction'));

            await waitFor(() =>
                expect(screen.getByRole('alert').textContent).toBe(
                    'The saved query folders file is unreadable.',
                ),
            );
        });

        it('shows a translated message when the folders file is unreadable', async () => {
            createFolder.mockRejectedValueOnce(FOLDERS_FILE_UNREADABLE);
            renderWithFolders();
            fireEvent.click(screen.getByLabelText('sidebar.newFolder'));
            fireEvent.change(screen.getByLabelText('sidebar.folderName'), {target: {value: 'Ops'}});
            fireEvent.click(screen.getByText('sidebar.createFolderAction'));

            await waitFor(() =>
                expect(screen.getByRole('alert').textContent).toBe('sidebar.foldersFileUnreadable'),
            );
        });

        it('shows a translated message when deleting fails on an unreadable folders file', async () => {
            deleteFolder.mockRejectedValueOnce(FOLDERS_FILE_UNREADABLE);
            renderWithFolders([savedQuery], [folderRef]);
            fireEvent.click(screen.getByLabelText('sidebar.deleteFolder: Reports'));
            fireEvent.click(screen.getByRole('button', {name: 'common.delete'}));

            await waitFor(() =>
                expect(toastSpy).toHaveBeenCalledWith(
                    'sidebar.folderActionFailed: sidebar.foldersFileUnreadable',
                    {kind: 'error'},
                ),
            );
        });

        it("preselects the query's current folder when the move dialog opens", () => {
            renderWithFolders();
            fireEvent.contextMenu(screen.getByText('Monthly'));
            fireEvent.click(screen.getByText('sidebar.moveToFolder'));
            expect(screen.getByText('sidebar.moveAction').closest('button')!.disabled).toBe(true);
            fireEvent.click(screen.getByText('common.cancel'));

            fireEvent.contextMenu(screen.getByText('Cleanup'));
            fireEvent.click(screen.getByText('sidebar.moveToFolder'));
            expect(screen.getByText('sidebar.unfiledFolderOption')).toBeTruthy();
        });

        it('moves a query from its context menu', async () => {
            renderWithFolders();
            fireEvent.contextMenu(screen.getByText('Cleanup'));
            fireEvent.click(screen.getByText('sidebar.moveToFolder'));

            fireEvent.click(screen.getByText('sidebar.unfiledFolderOption'));
            fireEvent.click(screen.getAllByText('Reports').at(-1)!);
            fireEvent.click(screen.getByText('sidebar.moveAction'));

            await waitFor(() => expect(moveQuery).toHaveBeenCalledWith('q1', 'f1'));
        });

        it('shows the SQL excerpt on rows that also show their folder location', () => {
            const deep = {
                ...filed,
                sql: "SELECT id\nFROM orders\nWHERE status = 'shipped'",
            };
            renderWithFolders([savedQuery, deep], [folderRef]);
            fireEvent.change(screen.getByPlaceholderText('sidebar.searchFavorites'), {
                target: {value: 'SHIPPED'},
            });

            const row = screen.getByText('Monthly').closest('button')!;
            expect(row.textContent).toContain('Reports');
            const mark = row.querySelector('mark');
            expect(mark?.textContent).toBe('shipped');
            expect(mark?.parentElement?.textContent).toBe("WHERE status = 'shipped'");

            const unfiledRow = screen.queryByText('Cleanup');
            expect(unfiledRow).toBeNull();
        });

        it('shows the excerpt on unfiled results next to their Unfiled label', () => {
            renderWithFolders();
            fireEvent.change(screen.getByPlaceholderText('sidebar.searchFavorites'), {
                target: {value: 'archived'},
            });
            const row = screen.getByText('Cleanup').closest('button')!;
            expect(row.textContent).toContain('sidebar.unfiled');
            expect(row.querySelector('mark')?.textContent).toBe('archived');
        });

        it('does not show an excerpt on folder rows when not searching', () => {
            renderWithFolders();
            expect(document.querySelector('mark')).toBeNull();
        });

        it('replays a filed query with its saved database', () => {
            renderWithFolders();
            fireEvent.doubleClick(screen.getByText('Monthly').closest('button')!);
            expect(openEditor).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({
                    initialQuery: 'SELECT 1 AS monthly',
                    database: 'analytics',
                    preventAutoRun: false,
                }),
            );
        });
    });

    describe('favorites search excerpt', () => {
        const multiline = {
            ...savedQuery,
            id: 'q2',
            name: 'Report',
            sql: "SELECT id\nFROM orders\nWHERE note = '<img src=x onerror=alert(1)>'",
        };

        const renderWithQueries = () => {
            vi.mocked(useSavedQueries).mockReturnValue({
                queries: [savedQuery, multiline],
                folders: [],
                saveQuery,
                deleteQuery: vi.fn(),
                getQueryVersions: vi.fn(),
                restoreQueryVersion: vi.fn(),
                updateQuery: vi.fn(),
            } as unknown as ReturnType<typeof useSavedQueries>);
            renderFavorites();
        };

        const search = (value: string) =>
            fireEvent.change(screen.getByPlaceholderText('sidebar.searchFavorites'), {
                target: {value},
            });

        it('shows the matching line, highlighted and as plain text', () => {
            renderWithQueries();
            search('<IMG SRC');

            const mark = screen.getByText('<img src', {selector: 'mark'});
            expect(mark.tagName).toBe('MARK');
            expect(mark.parentElement?.textContent).toContain(
                "WHERE note = '<img src=x onerror=alert(1)>'",
            );
            expect(document.querySelector('img')).toBeNull();
            expect(screen.queryByText('Cleanup')).toBeNull();
        });

        it('keeps name-only matches with their default preview', () => {
            renderWithQueries();
            search('cleanup');

            expect(screen.getByText('Cleanup')).toBeTruthy();
            expect(document.querySelector('mark')).toBeNull();
        });

        it('restores the default list when the search is cleared', () => {
            renderWithQueries();
            search('orders');
            expect(document.querySelector('mark')).not.toBeNull();

            search('');
            expect(document.querySelector('mark')).toBeNull();
            expect(screen.getByText('Cleanup')).toBeTruthy();
            expect(screen.getByText('Report')).toBeTruthy();
        });
    });
});

describe('ExplorerSidebar — create database / schema actions (#839)', () => {
    const stubSidebarHooks = () => {
        vi.mocked(useSavedQueries).mockReturnValue({
            queries: [],
            folders: [],
            deleteQuery: vi.fn(),
            getQueryVersions: vi.fn(),
            restoreQueryVersion: vi.fn(),
            updateQuery: vi.fn(),
            saveQuery: vi.fn(),
        } as unknown as ReturnType<typeof useSavedQueries>);
        vi.mocked(useQueryHistory).mockReturnValue({
            entries: [],
            isLoading: false,
            deleteEntry: vi.fn(),
            clearHistory: vi.fn(),
            recoveryNotice: null,
            dismissRecoveryNotice: vi.fn(),
        } as unknown as ReturnType<typeof useQueryHistory>);
        vi.mocked(useAlert).mockReturnValue({
            showAlert: vi.fn(),
        } as unknown as ReturnType<typeof useAlert>);
        vi.mocked(useDrivers).mockReturnValue({
            allDrivers: [],
        } as unknown as ReturnType<typeof useDrivers>);
        vi.mocked(useEditor).mockReturnValue({
            tabs: [],
            openNotebook: vi.fn(),
            updateTab: vi.fn(),
            closeTab: vi.fn(),
            addTab: vi.fn(),
            setActiveTabId: vi.fn(),
        } as unknown as ReturnType<typeof useEditor>);
        vi.mocked(useSettings).mockReturnValue({
            settings: {displayTimezone: 'auto'},
        } as unknown as ReturnType<typeof useSettings>);
        vi.mocked(useConnectionLayoutContext).mockReturnValue({
            splitView: {connectionIds: []},
            isSplitVisible: false,
            explorerConnectionId: null,
            setExplorerConnectionId: vi.fn(),
        } as unknown as ReturnType<typeof useConnectionLayoutContext>);
        vi.mocked(useDatabaseObjectNavigation).mockReturnValue({
            open: vi.fn(),
            count: vi.fn(),
            newConsole: vi.fn(),
            openRoutineDefinition: vi.fn(),
            openTriggerDefinition: vi.fn(),
            openDefinition: vi.fn(),
        } as unknown as ReturnType<typeof useDatabaseObjectNavigation>);
    };

    const baseDatabaseState = {
        activeConnectionId: 'c1',
        activeDriver: 'mysql',
        activeTable: null,
        setActiveTable: vi.fn(),
        tables: [],
        views: [],
        routines: [],
        triggers: [],
        schemas: [] as string[],
        connectionDataMap: {c1: {}},
        schemaDataMap: {},
        databaseDataMap: {},
        nestedDatabaseDataMap: {},
        selectedSchemas: [] as string[],
        selectedDatabases: [] as string[],
        connections: [],
        isLoadingTables: false,
        isLoadingSchemas: false,
        needsSchemaSelection: false,
        connect: vi.fn(),
        loadSchemaData: vi.fn(),
        refreshSchemaData: vi.fn(),
        setSelectedSchemas: vi.fn(),
        refreshSchemas: vi.fn(),
        loadDatabaseData: vi.fn(),
        setSelectedDatabases: vi.fn(),
        loadNestedSchemas: vi.fn(),
        setSelectedSchemasForDatabase: vi.fn(),
        refreshDatabaseSelection: vi.fn(),
    };

    beforeEach(() => {
        vi.clearAllMocks();
        stubSidebarHooks();
    });

    it('offers New Database on a MySQL multi-database connection', () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...baseDatabaseState,
            activeCapabilities: {
                schemas: false,
                file_based: false,
                folder_based: false,
                identifier_quote: '`',
                sql_dialect: 'mysql',
            },
            selectedDatabases: ['app'],
        } as unknown as ReturnType<typeof useDatabase>);

        renderSidebar();
        fireEvent.click(screen.getByRole('button', {name: 'sidebar.newDatabase'}));
        expect(screen.getByText('createDatabase.title')).toBeInTheDocument();
    });

    it('offers New Schema on a single-database PostgreSQL connection', () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...baseDatabaseState,
            activeDriver: 'postgres',
            activeCapabilities: {
                schemas: true,
                file_based: false,
                folder_based: false,
                identifier_quote: '"',
                sql_dialect: 'postgres',
            },
            schemas: ['public'],
            selectedSchemas: ['public'],
        } as unknown as ReturnType<typeof useDatabase>);

        renderSidebar();
        fireEvent.click(screen.getByRole('button', {name: 'sidebar.newSchema'}));
        expect(screen.getByText('createSchema.title')).toBeInTheDocument();
    });

    it('hides New Database on SQLite', () => {
        vi.mocked(useDatabase).mockReturnValue({
            ...baseDatabaseState,
            activeDriver: 'sqlite',
            activeCapabilities: {
                schemas: false,
                file_based: true,
                folder_based: false,
                identifier_quote: '"',
                sql_dialect: 'sqlite',
            },
        } as unknown as ReturnType<typeof useDatabase>);

        renderSidebar();
        expect(screen.queryByRole('button', {name: 'sidebar.newDatabase'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'sidebar.newSchema'})).not.toBeInTheDocument();
    });

    const postgresCaps = {
        schemas: true,
        file_based: false,
        folder_based: false,
        identifier_quote: '"',
        sql_dialect: 'postgres',
    };

    const submitCreateSchema = async (name: string) => {
        fireEvent.click(screen.getByRole('button', {name: 'sidebar.newSchema'}));
        fireEvent.change(screen.getByLabelText('createSchema.name'), {target: {value: name}});
        fireEvent.click(screen.getByRole('button', {name: 'createSchema.create'}));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'execute_query',
                expect.objectContaining({query: `CREATE SCHEMA "${name}"`}),
            );
        });
    };

    it('refreshes the picker after creating a schema with none selected', async () => {
        vi.mocked(invoke).mockResolvedValue({rows: [], columns: []});
        vi.mocked(useDatabase).mockReturnValue({
            ...baseDatabaseState,
            activeDriver: 'postgres',
            activeCapabilities: postgresCaps,
            schemas: ['public'],
            selectedSchemas: [],
            needsSchemaSelection: true,
        } as unknown as ReturnType<typeof useDatabase>);

        renderSidebar();
        await submitCreateSchema('store');

        await waitFor(() => {
            expect(baseDatabaseState.refreshSchemas).toHaveBeenCalled();
        });
        expect(baseDatabaseState.setSelectedSchemas).not.toHaveBeenCalled();
    });

    it('adds a created schema to an existing selection', async () => {
        vi.mocked(invoke).mockResolvedValue({rows: [], columns: []});
        vi.mocked(useDatabase).mockReturnValue({
            ...baseDatabaseState,
            activeDriver: 'postgres',
            activeCapabilities: postgresCaps,
            schemas: ['public'],
            selectedSchemas: ['public'],
        } as unknown as ReturnType<typeof useDatabase>);

        renderSidebar();
        await submitCreateSchema('store');

        await waitFor(() => {
            expect(baseDatabaseState.setSelectedSchemas).toHaveBeenCalledWith(['public', 'store']);
        });
        expect(baseDatabaseState.refreshSchemas).toHaveBeenCalled();
    });

    it('keeps the nested schema picker open after creating a schema with none selected', async () => {
        vi.mocked(invoke).mockResolvedValue({rows: [], columns: []});
        vi.mocked(useDatabase).mockReturnValue({
            ...baseDatabaseState,
            activeDriver: 'postgres',
            activeCapabilities: postgresCaps,
            selectedDatabases: ['app'],
            nestedDatabaseDataMap: {
                app: {
                    schemas: ['public'],
                    schemasLoaded: true,
                    isLoadingSchemas: false,
                    selectedSchemas: [],
                    activeSchema: null,
                    needsSchemaSelection: true,
                    schemaDataMap: {},
                },
            },
        } as unknown as ReturnType<typeof useDatabase>);

        renderSidebar();
        await submitCreateSchema('store');

        await waitFor(() => {
            expect(baseDatabaseState.loadNestedSchemas).toHaveBeenCalledWith(
                'app',
                undefined,
                true,
            );
        });
        expect(baseDatabaseState.setSelectedSchemasForDatabase).not.toHaveBeenCalled();
        expect(baseDatabaseState.setSelectedSchemas).not.toHaveBeenCalled();
    });

    it('adds a created schema to a nested database that already has a selection', async () => {
        vi.mocked(invoke).mockResolvedValue({rows: [], columns: []});
        vi.mocked(useDatabase).mockReturnValue({
            ...baseDatabaseState,
            activeDriver: 'postgres',
            activeCapabilities: postgresCaps,
            selectedDatabases: ['app'],
            nestedDatabaseDataMap: {
                app: {
                    schemas: ['public'],
                    schemasLoaded: true,
                    isLoadingSchemas: false,
                    selectedSchemas: ['public'],
                    activeSchema: 'public',
                    needsSchemaSelection: false,
                    schemaDataMap: {},
                },
            },
        } as unknown as ReturnType<typeof useDatabase>);

        renderSidebar();
        await submitCreateSchema('store');

        await waitFor(() => {
            expect(baseDatabaseState.setSelectedSchemasForDatabase).toHaveBeenCalledWith('app', [
                'public',
                'store',
            ]);
        });
        expect(baseDatabaseState.loadNestedSchemas).toHaveBeenCalledWith('app', undefined, true);
    });
});
