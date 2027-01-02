import {useState, type ComponentProps, type ReactNode} from 'react';
import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest';
import {act, render, screen, fireEvent, waitFor, within} from '@testing-library/react';
import {invoke} from '@tauri-apps/api/core';
const save = vi.hoisted(() => vi.fn());
const settingsState = vi.hoisted(() => ({
    activeExternalDrivers: undefined as string[] | undefined,
    update: vi.fn(),
}));

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({
        supports: (capability: string) => capability !== 'restartApplication',
        chooseSaveTarget: async (options: unknown) => {
            const reference = await save(options);
            return reference ? {reference} : null;
        },
        chooseServerPath: vi.fn(),
        chooseConnectionIcon: async () => 'connection-icons/draft.png',
        resolveAppAsset: async () => null,
    }),
}));
const localAdmin = vi.hoisted(() => vi.fn(() => true));
vi.mock('@/hooks/useLocalAdminAccess', () => ({
    useLocalAdminAccess: localAdmin,
}));
import {NewConnectionModal} from '@/components/modals/NewConnectionModal';
import {PluginSlotContext} from '@/contexts/PluginSlotContext';
import type {PluginSlotRegistryType} from '@/contexts/PluginSlotContext';
import type {SlotComponentProps, SlotContribution} from '@/types/pluginSlots';

interface MockSelectProps {
    ariaLabel?: string;
    value: string | null;
    options: string[];
    onChange: (value: string) => void;
    placeholder?: string;
    labels?: Record<string, string>;
}

const driverState = vi.hoisted(() => ({
    defaultPort: 15432 as number | null,
    defaultUsername: undefined as string | undefined,
    multiDatabase: false,
    uriPassthrough: false,
    setupDeclared: true,
    catalogueDriver: 'mysql' as
        'mysql' | 'sqlite' | 'cloud-provider' | 'olap-http' | 'verified-only',
    connectionFields: undefined as
        Record<string, {hidden?: boolean; label?: string; placeholder?: string}> | undefined,
}));

const k8sMocks = vi.hoisted(() => ({
    loadK8sConnections: vi.fn(),
    getK8sContexts: vi.fn(),
    getK8sNamespaces: vi.fn(),
    getK8sResources: vi.fn(),
    getK8sResourcePorts: vi.fn(),
    validateK8sPath: vi.fn(),
}));

const sshMocks = vi.hoisted(() => ({
    loadSshConnections: vi.fn(),
    testSshConnection: vi.fn(),
    listDockerContainers: vi.fn(),
}));

const credentialProfileMocks = vi.hoisted(() => ({
    loadCredentialProfiles: vi.fn().mockResolvedValue([]),
    createCredentialProfile: vi.fn(),
    deleteCredentialProfile: vi.fn(),
}));

const eventMocks = vi.hoisted(() => ({
    listen: vi.fn(),
    unlisten: vi.fn(),
}));

const alertMocks = vi.hoisted(() => ({
    showAlert: vi.fn(),
}));

// Exercise the database-list icons, which are absent from the shared mock.
vi.mock('lucide-react', async (importOriginal) => {
    return importOriginal<typeof import('lucide-react')>();
});

vi.mock('@tauri-apps/api/event', () => ({
    listen: eventMocks.listen,
}));

vi.mock('@/hooks/useTabularisClient', () => import('../../support/tauriBackedHooks'));

vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: alertMocks.showAlert}),
}));

vi.mock('@/components/ui/Modal', () => ({
    Modal: ({
        isOpen,
        onClose,
        children,
    }: {
        isOpen: boolean;
        onClose: () => void;
        children: ReactNode;
    }) =>
        isOpen ? (
            <div data-testid="modal">
                <button type="button" aria-label="modal-close" onClick={onClose} />
                {children}
            </div>
        ) : null,
}));

vi.mock('@/components/ui/SqlEditorWrapper', () => ({
    SqlEditorWrapper: () => null,
}));

vi.mock('@/components/ui/Select', () => ({
    Select: ({ariaLabel, value, options, onChange, placeholder, labels}: MockSelectProps) => (
        <select
            aria-label={ariaLabel ?? placeholder ?? 'select'}
            value={value ?? ''}
            onChange={(e) => onChange(e.target.value)}
        >
            <option value="">{placeholder ?? 'Select option'}</option>
            {options.map((option) => (
                <option key={option} value={option}>
                    {labels?.[option] ?? option}
                </option>
            ))}
        </select>
    ),
}));

vi.mock('@/hooks/useDrivers', () => ({
    useDrivers: () => ({
        drivers: [
            {
                id: 'cloud-provider',
                name: 'Cloud Provider',
                version: '1.0.0',
                ui_extensions: driverState.setupDeclared
                    ? [{slot: 'connection-modal.setup', module: './setup.js'}]
                    : [],
                capabilities: {
                    file_based: false,
                    supports_ssl: true,
                    schemas: true,
                    sql_dialect: 'postgres',
                },
            },
            {
                id: 'mysql',
                name: 'MySQL',
                version: '1.0.0',
                default_port: driverState.defaultPort,
                default_username: driverState.defaultUsername,
                connection_fields: driverState.connectionFields,
                is_builtin: true,
                capabilities: {
                    schemas: driverState.multiDatabase ? false : undefined,
                    file_based: false,
                    folder_based: false,
                    connection_string: true,
                    connection_uri: driverState.uriPassthrough,
                    connection_string_examples: [
                        {
                            label: 'Local MySQL',
                            value: 'mysql://root:pass@127.0.0.1:3306/shop',
                            description: 'Connect to a local database.',
                        },
                    ],
                    supports_ssl: true,
                    sql_dialect: 'mysql',
                },
            },
            ...['file-vault', 'folder-vault'].map((id) => ({
                id,
                name: id,
                version: '1.0.0',
                is_builtin: false,
                capabilities: {
                    file_based: id === 'file-vault',
                    folder_based: id === 'folder-vault',
                    connection_string: false,
                },
            })),
            {
                id: 'sqlite',
                name: 'SQLite',
                version: '1.0.0',
                default_port: null,
                is_builtin: true,
                capabilities: {
                    file_based: true,
                    folder_based: false,
                    connection_string: false,
                    supports_ssl: false,
                },
            },
            {
                id: 'postgres',
                name: 'PostgreSQL',
                version: '1.0.0',
                default_port: 5432,
                is_builtin: true,
                capabilities: {
                    file_based: false,
                    folder_based: false,
                    connection_string: true,
                    supports_ssl: true,
                    schemas: true,
                    sql_dialect: 'postgres',
                    query_timeout: true,
                },
            },
            {
                // Simulates the standalone PostgreSQL plugin (issue #614): a
                // non-"postgres" driver id whose manifest explicitly declares the
                // postgres SQL dialect. It does not declare query_timeout, so the
                // timeout field must stay hidden even though the dialect matches.
                id: 'postgresql',
                name: 'PostgreSQL',
                version: '1.0.0-beta.2',
                default_port: 5432,
                is_builtin: false,
                capabilities: {
                    file_based: false,
                    folder_based: false,
                    connection_string: true,
                    supports_ssl: true,
                    schemas: true,
                    sql_dialect: 'postgres',
                },
            },
            {
                // A flat multi-database plugin that declares the database input,
                // as SurrealDB does for the `namespace/database` to sign in to.
                id: 'surrealdb',
                name: 'SurrealDB',
                version: '0.1.1',
                default_port: 8000,
                is_builtin: false,
                connection_fields: {
                    database: {label: 'Namespace/Database', placeholder: 'namespace/database'},
                },
                capabilities: {
                    schemas: false,
                    file_based: false,
                    folder_based: false,
                    connection_string: true,
                    supports_ssl: true,
                    sql_dialect: 'mysql',
                },
            },
            {
                // A flat multi-database plugin that declares no database input.
                id: 'redis',
                name: 'Redis',
                version: '1.0.0',
                default_port: 6379,
                is_builtin: false,
                capabilities: {
                    schemas: false,
                    file_based: false,
                    folder_based: false,
                    connection_string: true,
                },
            },
            {
                // A cloud plugin that needs no host, as Firestore does.
                id: 'firestore',
                name: 'Firestore',
                version: '1.0.0',
                is_builtin: false,
                capabilities: {
                    file_based: false,
                    folder_based: false,
                    no_connection_required: true,
                },
            },
            {
                // A plugin that opens a local folder.
                id: 'csv-folder',
                name: 'CSV Folder',
                version: '1.0.0',
                is_builtin: false,
                capabilities: {file_based: false, folder_based: true},
            },
            {
                // A plugin that declares its own TLS modes.
                id: 'olap-http',
                name: 'OLAP over HTTP',
                version: '1.0.0',
                default_port: 8123,
                is_builtin: false,
                capabilities: {
                    file_based: false,
                    folder_based: false,
                    connection_string: true,
                    connection_string_example: 'olap://default@localhost:8123/default',
                    supports_ssl: true,
                    ssl_modes: {
                        modes: ['disable', 'require'],
                        default: 'disable',
                        url_params: [
                            {names: ['sslmode']},
                            {
                                names: ['secure', 'ssl'],
                                values: {
                                    true: 'require',
                                    '1': 'require',
                                    false: 'disable',
                                    '0': 'disable',
                                },
                            },
                        ],
                        url_export: {name: 'secure', values: {disable: 'false', require: 'true'}},
                    },
                },
            },
            {
                id: 'verified-only',
                name: 'Verified only',
                version: '1.0.0',
                default_port: 9440,
                is_builtin: false,
                capabilities: {
                    file_based: false,
                    folder_based: false,
                    supports_ssl: true,
                    ssl_modes: {modes: ['verify-full'], default: 'verify-full'},
                },
            },
        ],
        allDrivers: [],
        installedPlugins: [],
        loading: false,
        error: null,
        refresh: vi.fn(),
    }),
}));

vi.mock('@/hooks/usePluginSlotRegistry', () => ({
    usePluginSlotRegistry: () => ({
        getSlotContributions: () => [],
    }),
}));

afterEach(() => {
    driverState.defaultUsername = undefined;
    driverState.connectionFields = undefined;
    driverState.uriPassthrough = false;
    settingsState.activeExternalDrivers = undefined;
});

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({
        settings: {activeExternalDrivers: settingsState.activeExternalDrivers},
        updateSetting: settingsState.update,
    }),
}));

vi.mock('@/hooks/useConnectionCatalogue', () => ({
    useConnectionCatalogue: () => {
        const engine = driverState.catalogueDriver;
        const name =
            engine === 'cloud-provider'
                ? 'Cloud Provider'
                : engine === 'sqlite'
                  ? 'SQLite'
                  : 'MySQL';
        return {
            groups: [
                {
                    engine,
                    displayName: name,
                    primaryParadigm: 'sql',
                    secondaryParadigms: [],
                    installed: true,
                    verified: true,
                    platformSupported: true,
                    downloads: null,
                    drivers: [
                        {
                            slug: engine,
                            name,
                            engine,
                            paradigms: ['sql'],
                            verified: true,
                            installed: true,
                            installedVersion: '1.0.0',
                            latestVersion: '1.0.0',
                            isBuiltin: engine === 'mysql' || engine === 'sqlite',
                            platformSupported: true,
                            downloads: null,
                            updateAvailable: false,
                            icon: null,
                            color: null,
                        },
                    ],
                },
            ],
            facets: [],
            loading: false,
            registryOffline: false,
            refresh: vi.fn(),
        };
    },
}));

vi.mock('@/utils/ssh', () => ({
    loadSshConnections: () => sshMocks.loadSshConnections(),
    testSshConnection: (ssh: unknown, options: unknown) => sshMocks.testSshConnection(ssh, options),
    listDockerContainers: (ssh: unknown, options: unknown) =>
        sshMocks.listDockerContainers(ssh, options),
    sshProfileRequest: (ssh: {id: string}) => ({...ssh, connection_id: ssh.id}),
    formatJumpChainLabel: () => null,
}));

vi.mock('@/utils/credentialProfiles', () => ({
    loadCredentialProfiles: async () => {
        const result = await credentialProfileMocks.loadCredentialProfiles();
        return Array.isArray(result) ? result : [];
    },
    createCredentialProfile: (name: string, username: string, password: string, client?: unknown) =>
        credentialProfileMocks.createCredentialProfile(name, username, password, client),
    deleteCredentialProfile: (id: string, client?: unknown) =>
        credentialProfileMocks.deleteCredentialProfile(id, client),
    validateCredentialProfileForm: (
        data: {name?: string; username?: string; password?: string},
        options: {requirePassword: boolean},
    ) => {
        if (!data.name?.trim()) {
            return {isValid: false, errorKey: 'credentialProfiles.errors.nameRequired'};
        }
        if (!data.username?.trim()) {
            return {isValid: false, errorKey: 'credentialProfiles.errors.usernameRequired'};
        }
        if (options.requirePassword && !data.password?.trim()) {
            return {isValid: false, errorKey: 'credentialProfiles.errors.passwordRequired'};
        }
        return {isValid: true};
    },
}));

vi.mock('@/components/modals/CredentialProfilesModal', () => ({
    CredentialProfilesModal: () => null,
}));

vi.mock('@/utils/k8s', () => ({
    loadK8sConnections: () => k8sMocks.loadK8sConnections(),
    getK8sContexts: (options?: unknown) =>
        options === undefined ? k8sMocks.getK8sContexts() : k8sMocks.getK8sContexts(options),
    getK8sNamespaces: (context: string, options?: unknown) =>
        options === undefined
            ? k8sMocks.getK8sNamespaces(context)
            : k8sMocks.getK8sNamespaces(context, options),
    getK8sResources: (
        context: string,
        namespace: string,
        resourceType: string,
        options?: unknown,
    ) =>
        options === undefined
            ? k8sMocks.getK8sResources(context, namespace, resourceType)
            : k8sMocks.getK8sResources(context, namespace, resourceType, options),
    getK8sResourcePorts: (
        context: string,
        namespace: string,
        resourceType: string,
        resourceName: string,
        options?: unknown,
    ) =>
        options === undefined
            ? k8sMocks.getK8sResourcePorts(context, namespace, resourceType, resourceName)
            : k8sMocks.getK8sResourcePorts(context, namespace, resourceType, resourceName, options),
    validateK8sPath: (path: string, kind: string) => k8sMocks.validateK8sPath(path, kind),
}));

vi.mock('@/components/modals/SshConnectionsModal', () => ({
    SshConnectionsModal: ({isOpen, onClose}: {isOpen: boolean; onClose: () => void}) =>
        isOpen ? (
            <button type="button" onClick={onClose}>
                close-ssh-manager
            </button>
        ) : null,
}));

vi.mock('@/components/modals/K8sConnectionsModal', () => ({
    K8sConnectionsModal: () => null,
}));

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });

    return {promise, resolve, reject};
}

type InitialConnection = NonNullable<
    ComponentProps<typeof NewConnectionModal>['initialConnection']
>;
type InitialConnectionParams = InitialConnection['params'];

function createInitialConnection(params: Partial<InitialConnectionParams>): InitialConnection {
    return {
        id: 'connection-1',
        name: 'Existing K8s database',
        params: {
            driver: 'mysql',
            database: 'database',
            ...params,
        },
    };
}

function renderModal(initialConnection?: InitialConnection) {
    return render(
        <NewConnectionModal
            isOpen={true}
            onClose={vi.fn()}
            onSave={vi.fn()}
            initialConnection={initialConnection}
        />,
    );
}

function ClosableModalHarness({initialConnection}: {initialConnection: InitialConnection}) {
    const [isOpen, setIsOpen] = useState(true);
    return (
        <>
            <button type="button" onClick={() => setIsOpen(true)}>
                reopen
            </button>
            <NewConnectionModal
                isOpen={isOpen}
                onClose={() => setIsOpen(false)}
                onSave={vi.fn()}
                initialConnection={initialConnection}
            />
        </>
    );
}

function SwitchingModalHarness({initialConnection}: {initialConnection: InitialConnection}) {
    const [isOpen, setIsOpen] = useState(true);
    const [currentConnection, setCurrentConnection] = useState<InitialConnection | undefined>(
        initialConnection,
    );
    return (
        <>
            <button
                type="button"
                onClick={() => {
                    setCurrentConnection(undefined);
                    setIsOpen(true);
                }}
            >
                open-new
            </button>
            <NewConnectionModal
                isOpen={isOpen}
                onClose={() => setIsOpen(false)}
                onSave={vi.fn()}
                initialConnection={currentConnection}
            />
        </>
    );
}

// A new connection opens on the catalogue step; picking an engine is what a user
// does to reach the form.
function pickEngineFromCatalogue() {
    fireEvent.click(screen.getByRole('button', {name: 'connectionCatalogue.connectTo'}));
}

describe('NewConnectionModal layout', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 15432;
        driverState.multiDatabase = false;
        vi.mocked(invoke).mockResolvedValue('ok');
        sshMocks.loadSshConnections.mockResolvedValue([]);
        sshMocks.testSshConnection.mockResolvedValue('ok');
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        k8sMocks.getK8sContexts.mockResolvedValue(['ctx']);
        k8sMocks.getK8sNamespaces.mockResolvedValue(['db']);
        k8sMocks.getK8sResources.mockResolvedValue(['mysql-svc']);
        k8sMocks.getK8sResourcePorts.mockResolvedValue([6543]);
        k8sMocks.validateK8sPath.mockResolvedValue(undefined);
    });

    describe('default database selection', () => {
        const databases = ['analytics', 'production', 'reporting'];

        async function openDatabaseSelection(selected = databases) {
            driverState.multiDatabase = true;
            vi.mocked(invoke).mockImplementation(async (command) =>
                command === 'list_databases' ? databases : 'ok',
            );
            renderModal(
                createInitialConnection({
                    host: 'localhost',
                    database: selected,
                }),
            );
            fireEvent.click(await screen.findByText('newConnection.selectDatabases'));
            return screen.findByRole('combobox', {name: 'newConnection.defaultDatabase'});
        }

        it('restores and saves a non-alphabetical default using the existing format', async () => {
            const select = await openDatabaseSelection(['production', 'analytics', 'reporting']);
            expect(select).toHaveValue('production');
            fireEvent.change(select, {target: {value: 'reporting'}});
            fireEvent.click(screen.getByText('newConnection.save'));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith(
                    'update_connection',
                    expect.objectContaining({
                        params: expect.objectContaining({
                            database: ['reporting', 'production', 'analytics'],
                        }),
                    }),
                ),
            );
        });

        it('keeps the draft default and deselection when databases are reloaded', async () => {
            const select = await openDatabaseSelection();
            fireEvent.change(select, {target: {value: 'reporting'}});
            fireEvent.click(screen.getByRole('button', {name: 'analytics', exact: true}));
            vi.mocked(invoke).mockClear();
            fireEvent.click(screen.getByText('newConnection.loadDatabases'));
            await waitFor(() =>
                expect(screen.getByText('newConnection.loadDatabases')).not.toBeDisabled(),
            );
            expect(select).toHaveValue('reporting');
            expect(
                screen.queryByRole('option', {name: 'analytics', exact: true}),
            ).not.toBeInTheDocument();
            fireEvent.click(screen.getByText('newConnection.save'));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith(
                    'update_connection',
                    expect.objectContaining({
                        params: expect.objectContaining({database: ['reporting', 'production']}),
                    }),
                ),
            );
        });

        it('falls back to the next selected database when the default is removed', async () => {
            const select = await openDatabaseSelection();
            fireEvent.change(select, {target: {value: 'reporting'}});
            fireEvent.click(screen.getByRole('button', {name: 'reporting', exact: true}));
            expect(select).toHaveValue('analytics');
            fireEvent.click(screen.getByRole('button', {name: 'analytics', exact: true}));
            expect(select).toHaveValue('production');
            fireEvent.click(screen.getByText('newConnection.save'));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith(
                    'update_connection',
                    expect.objectContaining({
                        params: expect.objectContaining({database: 'production'}),
                    }),
                ),
            );
        });

        it('saves the chosen default for a new connection', async () => {
            driverState.multiDatabase = true;
            vi.mocked(invoke).mockImplementation(async (command) => {
                if (command === 'list_databases') return databases;
                if (command === 'save_connection') return {id: 'new-connection'};
                return 'ok';
            });
            renderModal();
            pickEngineFromCatalogue();
            fireEvent.change(screen.getByPlaceholderText('newConnection.namePlaceholder'), {
                target: {value: 'Local'},
            });
            fireEvent.change(screen.getByPlaceholderText('localhost'), {
                target: {value: 'localhost'},
            });
            fireEvent.click(screen.getByText('newConnection.selectDatabases'));
            fireEvent.click(screen.getByText('newConnection.chooseDatabases'));
            fireEvent.click(screen.getByText('newConnection.loadDatabases'));
            fireEvent.click(await screen.findByRole('button', {name: 'analytics', exact: true}));
            fireEvent.click(screen.getByRole('button', {name: 'production', exact: true}));
            fireEvent.change(
                screen.getByRole('combobox', {name: 'newConnection.defaultDatabase'}),
                {target: {value: 'production'}},
            );
            fireEvent.click(screen.getByText('newConnection.save'));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith(
                    'save_connection',
                    expect.objectContaining({
                        params: expect.objectContaining({database: ['production', 'analytics']}),
                    }),
                ),
            );
        });

        it('does not persist a stale default in all-databases mode', async () => {
            const select = await openDatabaseSelection();
            fireEvent.change(select, {target: {value: 'reporting'}});
            fireEvent.click(screen.getByText('newConnection.allDatabases'));
            expect(
                screen.queryByRole('combobox', {name: 'newConnection.defaultDatabase'}),
            ).not.toBeInTheDocument();
            fireEvent.click(screen.getByText('newConnection.save'));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith(
                    'update_connection',
                    expect.objectContaining({params: expect.objectContaining({database: ''})}),
                ),
            );
        });
    });

    it('requires a password when recovering a missing one', async () => {
        const snapshot = createInitialConnection({host: 'orders.example', username: 'demo'});
        render(
            <NewConnectionModal
                isOpen
                onClose={vi.fn()}
                initialConnection={snapshot}
                promptForPassword
            />,
        );
        await screen.findByDisplayValue('orders.example');
        fireEvent.click(screen.getByText('newConnection.save'));
        expect(
            await screen.findByText('credentialProfiles.errors.passwordRequired'),
        ).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith('update_connection', expect.anything());
    });

    it.each(['set_connection_appearance', 'set_connection_tags'])(
        'retries recovery with its own committed snapshot after %s fails',
        async (failedCommand) => {
            const snapshot = createInitialConnection({host: 'orders.example', username: 'demo'});
            const updated = {...snapshot, params: {...snapshot.params, save_in_keychain: true}};
            let failed = false;
            vi.mocked(invoke).mockImplementation(async (command) => {
                if (command === 'update_connection') return updated;
                if (!failed && command === failedCommand) {
                    failed = true;
                    throw new Error('persistence failed');
                }
                return 'ok';
            });
            const onClose = vi.fn();
            render(
                <NewConnectionModal
                    isOpen
                    onClose={onClose}
                    initialConnection={snapshot}
                    promptForPassword
                />,
            );
            await screen.findByDisplayValue('orders.example');
            fireEvent.change(document.querySelector('input[type="password"]')!, {
                target: {value: 'test-password'},
            });
            const save = screen.getByText('newConnection.save');
            fireEvent.click(save);
            await waitFor(() => {
                expect(failed).toBe(true);
                expect(save).toBeEnabled();
            });
            expect(onClose).not.toHaveBeenCalled();
            fireEvent.click(save);
            await waitFor(() => expect(onClose).toHaveBeenCalled());
            const updates = vi
                .mocked(invoke)
                .mock.calls.filter(([cmd]) => cmd === 'update_connection');
            expect(updates).toHaveLength(2);
            expect(updates[0][1]).toMatchObject({expectedConnection: snapshot});
            expect(updates[1][1]).toMatchObject({expectedConnection: updated});
            expect(invoke).not.toHaveBeenCalledWith('get_connection_by_id', expect.anything());
        },
    );

    it('binds password recovery to the redacted connection that failed', async () => {
        const snapshot = createInitialConnection({host: 'orders.example', username: 'demo'});
        render(
            <NewConnectionModal
                isOpen
                onClose={vi.fn()}
                initialConnection={snapshot}
                promptForPassword
            />,
        );
        expect(await screen.findByDisplayValue('orders.example')).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith('get_connection_by_id', expect.anything());
        fireEvent.change(document.querySelector('input[type="password"]')!, {
            target: {value: 'test-password'},
        });
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    expectedConnection: snapshot,
                    params: expect.objectContaining({
                        host: 'orders.example',
                        password: 'test-password',
                    }),
                }),
            ),
        );
        expect(snapshot.params.password).toBeUndefined();
    });

    it('saves a passthrough connection whose URI only lives in the keychain', async () => {
        // The browser receives a redacted connection: the URI stays on the server.
        driverState.uriPassthrough = true;
        const stored = createInitialConnection({
            database: '',
            save_in_keychain: true,
            connection_uri_in_keychain: true,
        });
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'get_connection_by_id' ? stored : 'ok',
        );
        renderModal(stored);
        expect(
            await screen.findByPlaceholderText('newConnection.connectionUriStored'),
        ).toBeInTheDocument();
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({connection_uri_in_keychain: true}),
                }),
            ),
        );
        expect(screen.queryByText('newConnection.connectionUriRequired')).toBeNull();
    });

    it('fills and parses a selected connection string example', async () => {
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'list_databases' ? [] : 'ok',
        );
        renderModal();
        pickEngineFromCatalogue();

        fireEvent.change(
            screen.getByRole('combobox', {
                name: 'newConnection.connectionStringExample',
            }),
            {target: {value: 'mysql://root:pass@127.0.0.1:3306/shop'}},
        );

        expect(
            screen.getByPlaceholderText('newConnection.connectionStringPlaceholder'),
        ).toHaveValue('mysql://root:pass@127.0.0.1:3306/shop');
        expect(screen.getByText('Connect to a local database.')).toBeInTheDocument();
        await waitFor(() =>
            expect(screen.getByPlaceholderText('localhost')).toHaveValue('127.0.0.1'),
        );
    });

    it('picks the tunnel on the General tab, one route at a time', async () => {
        renderModal();
        pickEngineFromCatalogue();

        for (const tab of ['SSH', 'Kubernetes', 'AWS SSM']) {
            expect(screen.queryByRole('button', {name: tab})).not.toBeInTheDocument();
        }
        const direct = screen.getByRole('radio', {name: 'newConnection.connectDirect'});
        expect(direct).toBeChecked();

        fireEvent.click(screen.getByRole('radio', {name: 'SSH'}));
        expect(screen.getByText('newConnection.createInlineSsh')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('radio', {name: 'AWS SSM'}));
        expect(screen.getByRole('radio', {name: 'SSH'})).not.toBeChecked();
        expect(screen.queryByText('newConnection.createInlineSsh')).not.toBeInTheDocument();

        fireEvent.click(direct);
        fillSaveFields();
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'save_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        ssh_enabled: false,
                        k8s_enabled: false,
                        ssm_enabled: false,
                    }),
                }),
            );
        });
    });

    it('turns off every tunnel of an older connection when Direct is chosen', async () => {
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssh_enabled: true,
                ssh_host: 'bastion',
                ssh_user: 'deploy',
                ssh_port: 22,
                k8s_enabled: true,
                ssm_enabled: true,
            }),
        );
        fireEvent.click(await screen.findByRole('radio', {name: 'newConnection.connectDirect'}));
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        ssh_enabled: false,
                        k8s_enabled: false,
                        ssm_enabled: false,
                    }),
                }),
            );
        });
    });

    it('keeps only the shown tunnel of an older connection with several enabled', async () => {
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssh_enabled: true,
                ssh_host: 'bastion',
                ssh_user: 'deploy',
                ssh_port: 22,
                ssm_enabled: true,
            }),
        );
        expect(await screen.findByRole('radio', {name: 'SSH'})).toBeChecked();
        // The hidden SSM tunnel has no target; it must not block the save.
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        ssh_enabled: true,
                        k8s_enabled: false,
                        ssm_enabled: false,
                    }),
                }),
            );
        });
    });

    it.each(['postgresql', 'surrealdb', 'redis'])(
        'offers the tunnel routes on the General tab for the %s network plugin',
        async (driver) => {
            vi.mocked(invoke).mockImplementation(async (command) =>
                ['list_databases', 'list_connection_tags'].includes(String(command)) ? [] : 'ok',
            );
            renderModal(createInitialConnection({driver, host: 'db.internal', username: 'u'}));

            fireEvent.click(await screen.findByRole('radio', {name: 'SSH'}));
            expect(screen.getByText('newConnection.createInlineSsh')).toBeInTheDocument();
            fireEvent.click(screen.getByRole('radio', {name: 'Kubernetes'}));
            expect(screen.getByRole('radio', {name: 'SSH'})).not.toBeChecked();
            expect(screen.getByRole('radio', {name: 'Kubernetes'})).toBeChecked();
        },
    );

    it.each(['firestore', 'csv-folder', 'sqlite'])(
        'shows no tunnel routes for the %s driver, which has no network endpoint',
        async (driver) => {
            renderModal(createInitialConnection({driver}));

            expect(await screen.findByTestId('modal')).toBeInTheDocument();
            expect(screen.queryByText('newConnection.connectVia')).not.toBeInTheDocument();
            expect(screen.queryByRole('radio', {name: 'SSH'})).not.toBeInTheDocument();
        },
    );

    it('keeps the dialog shell at a stable viewport-bounded height', () => {
        const {container} = renderModal();
        const shell = container.querySelector('fieldset');

        expect(shell).toHaveClass('h-[min(760px,90vh)]');
        expect(shell).toHaveClass('overflow-hidden');
        expect(shell).toHaveClass('flex');
        expect(shell).toHaveClass('flex-col');
    });

    it('applies additive hide and label overrides to common fields', () => {
        driverState.connectionFields = {
            host: {hidden: true},
            port: {hidden: true},
            username: {hidden: true},
            password: {label: 'Credential'},
            database: {label: 'GCP Project ID', placeholder: 'billing-project'},
        };

        renderModal(createInitialConnection({password: '', host: '', username: ''}));

        expect(screen.queryByText('newConnection.host')).not.toBeInTheDocument();
        expect(screen.queryByText('newConnection.port')).not.toBeInTheDocument();
        expect(screen.queryByText('newConnection.username')).not.toBeInTheDocument();
        expect(screen.getByText('Credential')).toBeInTheDocument();
        expect(screen.getByText('GCP Project ID')).toBeInTheDocument();
    });

    it('does not require a database name the plugin hides', async () => {
        driverState.connectionFields = {database: {hidden: true}};
        vi.mocked(invoke).mockResolvedValue('ok');

        renderModal(createInitialConnection({database: ''}));
        expect(screen.queryByText('newConnection.dbName')).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('newConnection.testConnection'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('test_connection', expect.anything());
        });
        expect(screen.queryByText('newConnection.dbNameRequired')).not.toBeInTheDocument();
    });
});

async function openInlineK8s() {
    const view = renderModal();
    pickEngineFromCatalogue();
    fireEvent.click(screen.getByRole('radio', {name: 'Kubernetes'}));
    fireEvent.click(screen.getByText('newConnection.createInlineK8s'));

    await waitFor(() => {
        expect(screen.getByRole('option', {name: 'ctx'})).toBeInTheDocument();
    });
    return view;
}

function openAdvancedSettings(): HTMLInputElement {
    fireEvent.click(screen.getByText('k8sConnections.advancedSettings'));
    return screen.getByLabelText('k8sConnections.kubectlPath') as HTMLInputElement;
}

function fillSaveFields() {
    fireEvent.change(screen.getByPlaceholderText('newConnection.namePlaceholder'), {
        target: {value: 'K8s database'},
    });
    fireEvent.click(screen.getByText('newConnection.general'));
    fireEvent.change(screen.getByPlaceholderText('newConnection.dbNamePlaceholder'), {
        target: {value: 'database'},
    });
}

async function chooseServiceResource() {
    fireEvent.change(screen.getByLabelText('newConnection.chooseContext'), {
        target: {value: 'ctx'},
    });

    await waitFor(() => {
        expect(screen.getByRole('option', {name: 'db'})).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('newConnection.chooseNamespace'), {
        target: {value: 'db'},
    });

    fireEvent.change(screen.getByLabelText('newConnection.k8sSelectType'), {
        target: {value: 'service'},
    });

    await waitFor(() => {
        expect(screen.getByRole('option', {name: 'mysql-svc'})).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText('newConnection.chooseResource'), {
        target: {value: 'mysql-svc'},
    });
}

describe('NewConnectionModal K8s port defaults', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 15432;
        vi.mocked(invoke).mockResolvedValue('ok');
        sshMocks.loadSshConnections.mockResolvedValue([]);
        sshMocks.testSshConnection.mockResolvedValue('ok');
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        k8sMocks.getK8sContexts.mockResolvedValue(['ctx']);
        k8sMocks.getK8sNamespaces.mockResolvedValue(['db']);
        k8sMocks.getK8sResources.mockResolvedValue(['mysql-svc']);
        k8sMocks.getK8sResourcePorts.mockResolvedValue([6543]);
        k8sMocks.validateK8sPath.mockResolvedValue(undefined);
    });

    it('uses the active driver default as the effective inline K8s port', async () => {
        k8sMocks.getK8sResourcePorts.mockResolvedValue([]);
        await openInlineK8s();
        await chooseServiceResource();

        const portInput = screen.getByPlaceholderText('15432');
        expect(portInput).toHaveAttribute('type', 'number');
        expect(portInput).toHaveValue(15432);

        fireEvent.click(screen.getByText('newConnection.testConnection'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'test_connection',
                expect.objectContaining({
                    request: expect.objectContaining({
                        params: expect.objectContaining({
                            k8s_enabled: true,
                            k8s_port: 15432,
                        }),
                    }),
                }),
            );
        });
    });

    it('restores the retained Kubernetes setup of an older SSH connection', async () => {
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssh_enabled: true,
                ssh_host: 'bastion',
                ssh_user: 'deploy',
                ssh_port: 22,
                k8s_enabled: true,
                k8s_context: 'ctx',
                k8s_namespace: 'db',
                k8s_resource_type: 'service',
                k8s_resource_name: 'mysql-svc',
            }),
        );
        fireEvent.click(await screen.findByRole('radio', {name: 'Kubernetes'}));

        expect(await screen.findByRole('option', {name: 'db'})).toBeInTheDocument();
        expect(await screen.findByRole('option', {name: 'mysql-svc'})).toBeInTheDocument();
        await waitFor(() => {
            expect(k8sMocks.getK8sResourcePorts).toHaveBeenCalledWith(
                'ctx',
                'db',
                'service',
                'mysql-svc',
            );
        });
    });

    it('runs kubectl on the SSH host of a saved SSH profile', async () => {
        sshMocks.loadSshConnections.mockResolvedValue([
            {id: 'bastion', name: 'Bastion', host: 'b.example', port: 22, user: 'ops'},
        ]);
        await openInlineK8s();
        k8sMocks.getK8sContexts.mockClear();

        fireEvent.click(screen.getByRole('radio', {name: 'newConnection.k8sKubectlRemote'}));
        expect(screen.queryByText('k8sConnections.advancedSettings')).not.toBeInTheDocument();
        fireEvent.change(screen.getByLabelText('-- newConnection.selectSshConnection --'), {
            target: {value: 'bastion'},
        });

        await waitFor(() => {
            expect(k8sMocks.getK8sContexts).toHaveBeenCalledWith(
                expect.objectContaining({
                    ssh: {
                        mode: 'remote',
                        ssh: expect.objectContaining({connection_id: 'bastion'}),
                    },
                }),
            );
        });
        await chooseServiceResource();
        expect(k8sMocks.getK8sNamespaces).toHaveBeenLastCalledWith(
            'ctx',
            expect.objectContaining({ssh: expect.objectContaining({mode: 'remote'})}),
        );
        fillSaveFields();
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'save_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        k8s_enabled: true,
                        k8s_ssh_mode: 'remote',
                        ssh_enabled: false,
                        ssh_connection_id: 'bastion',
                    }),
                }),
            );
        });
    });

    it('needs an SSH profile to reach the cluster through', async () => {
        await openInlineK8s();
        fireEvent.click(screen.getByRole('radio', {name: 'newConnection.k8sKubectlRemote'}));
        fillSaveFields();
        fireEvent.click(screen.getByText('newConnection.save'));

        expect(await screen.findByText('newConnection.k8sSshProfileRequired')).toBeInTheDocument();
        expect(invoke).not.toHaveBeenCalledWith('save_connection', expect.anything());
    });

    it('drops an inline SSH login once the cluster goes through an SSH profile', async () => {
        sshMocks.loadSshConnections.mockResolvedValue([
            {id: 'bastion', name: 'Bastion', host: 'b.example', port: 22, user: 'ops'},
        ]);
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssh_enabled: true,
                ssh_host: 'old-host',
                ssh_user: 'deploy',
                ssh_port: 22,
            }),
        );
        fireEvent.click(await screen.findByRole('radio', {name: 'Kubernetes'}));
        fireEvent.click(screen.getByText('newConnection.createInlineK8s'));
        await screen.findByRole('option', {name: 'ctx'});
        fireEvent.click(screen.getByRole('radio', {name: 'newConnection.k8sKubectlRemote'}));
        fireEvent.change(screen.getByLabelText('-- newConnection.selectSshConnection --'), {
            target: {value: 'bastion'},
        });
        // Contexts reload through the profile once it is picked.
        await screen.findByLabelText('newConnection.chooseContext');
        await chooseServiceResource();
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            const saved = vi
                .mocked(invoke)
                .mock.calls.find(([command]) =>
                    ['save_connection', 'update_connection'].includes(command as string),
                );
            expect(saved?.[1]).toEqual(
                expect.objectContaining({
                    params: expect.objectContaining({
                        k8s_ssh_mode: 'remote',
                        ssh_connection_id: 'bastion',
                        ssh_host: undefined,
                        ssh_user: undefined,
                    }),
                }),
            );
        });
    });

    it('opens a saved Kubernetes-over-SSH connection with discovery through that login', async () => {
        sshMocks.loadSshConnections.mockResolvedValue([
            {id: 'bastion', name: 'Bastion', host: 'b.example', port: 22, user: 'ops'},
        ]);
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                k8s_enabled: true,
                k8s_ssh_mode: 'remote',
                ssh_connection_id: 'bastion',
                ssh_user: 'override',
                k8s_context: 'ctx',
                k8s_namespace: 'db',
                k8s_resource_type: 'service',
                k8s_resource_name: 'mysql-svc',
            }),
        );
        const route = {
            ssh: {
                mode: 'remote',
                ssh: expect.objectContaining({connection_id: 'bastion', user: 'override'}),
            },
        };

        await waitFor(() => {
            expect(k8sMocks.getK8sNamespaces).toHaveBeenCalledWith(
                'ctx',
                expect.objectContaining(route),
            );
            expect(k8sMocks.getK8sResources).toHaveBeenCalledWith(
                'ctx',
                'db',
                'service',
                expect.objectContaining(route),
            );
        });
        // Nothing went to the local kubectl.
        expect(k8sMocks.getK8sNamespaces).not.toHaveBeenCalledWith('ctx', undefined);
        expect(k8sMocks.getK8sContexts).toHaveBeenCalledWith(expect.objectContaining(route));
        expect(k8sMocks.getK8sContexts).not.toHaveBeenCalledWith(undefined);
    });

    it('drops the saved SSH route discovery once kubectl is switched to this machine', async () => {
        let resolveProfiles: (value: unknown[]) => void = () => {};
        sshMocks.loadSshConnections.mockReturnValue(
            new Promise((resolve) => {
                resolveProfiles = resolve;
            }),
        );
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                k8s_enabled: true,
                k8s_ssh_mode: 'remote',
                ssh_connection_id: 'bastion',
                k8s_context: 'ctx',
            }),
        );
        fireEvent.click(await screen.findByRole('radio', {name: 'newConnection.k8sKubectlLocal'}));
        await act(async () => {
            resolveProfiles([
                {id: 'bastion', name: 'Bastion', host: 'b.example', port: 22, user: 'ops'},
            ]);
        });

        expect(k8sMocks.getK8sContexts).not.toHaveBeenCalledWith(
            expect.objectContaining({ssh: expect.anything()}),
        );
    });

    it('drops the cluster picked through an SSH profile once Manage points it elsewhere', async () => {
        const bastion = {id: 'bastion', name: 'Bastion', port: 22, user: 'ops'};
        sshMocks.loadSshConnections.mockResolvedValue([{...bastion, host: 'b.example'}]);
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                k8s_enabled: true,
                k8s_ssh_mode: 'remote',
                ssh_connection_id: 'bastion',
                k8s_context: 'ctx',
                k8s_namespace: 'db',
                k8s_resource_type: 'service',
                k8s_resource_name: 'mysql-svc',
            }),
        );
        await waitFor(() => expect(k8sMocks.getK8sContexts).toHaveBeenCalled());

        fireEvent.click(screen.getByRole('radio', {name: 'SSH'}));
        fireEvent.click(screen.getByText('newConnection.manageSshConnections'));
        sshMocks.loadSshConnections.mockResolvedValue([{...bastion, host: 'c.example'}]);
        await act(async () => {
            fireEvent.click(screen.getByText('close-ssh-manager'));
        });
        fireEvent.click(screen.getByRole('radio', {name: 'Kubernetes'}));
        fireEvent.click(screen.getByText('newConnection.save'));

        await act(async () => {});
        expect(invoke).not.toHaveBeenCalledWith(
            'update_connection',
            expect.objectContaining({
                params: expect.objectContaining({k8s_context: 'ctx'}),
            }),
        );
    });

    it('drops the cluster picked through an SSH profile once its user override changes', async () => {
        sshMocks.loadSshConnections.mockResolvedValue([
            {id: 'bastion', name: 'Bastion', host: 'b.example', port: 22, user: 'ops'},
        ]);
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                k8s_enabled: true,
                k8s_ssh_mode: 'remote',
                ssh_connection_id: 'bastion',
                k8s_context: 'ctx',
                k8s_namespace: 'db',
                k8s_resource_type: 'service',
                k8s_resource_name: 'mysql-svc',
            }),
        );
        await waitFor(() => expect(k8sMocks.getK8sContexts).toHaveBeenCalled());

        fireEvent.click(screen.getByRole('radio', {name: 'SSH'}));
        fireEvent.change(await screen.findByPlaceholderText('ops'), {target: {value: 'admin'}});
        fireEvent.click(screen.getByRole('radio', {name: 'Kubernetes'}));
        fireEvent.click(screen.getByText('newConnection.save'));

        await act(async () => {});
        expect(invoke).not.toHaveBeenCalledWith(
            'update_connection',
            expect.objectContaining({
                params: expect.objectContaining({k8s_context: 'ctx'}),
            }),
        );
    });

    it('offers kubectl over SSH only to local administrators', async () => {
        localAdmin.mockReturnValue(false);
        try {
            await openInlineK8s();
            expect(
                screen.queryByRole('radio', {name: 'newConnection.k8sKubectlRemote'}),
            ).not.toBeInTheDocument();
        } finally {
            localAdmin.mockReturnValue(true);
        }
    });

    it('clearing a manual K8s port re-enables single-port auto-prefill', async () => {
        await openInlineK8s();

        const portInput = screen.getByPlaceholderText('15432');
        fireEvent.change(portInput, {target: {value: '9999'}});
        await chooseServiceResource();

        expect(k8sMocks.getK8sResourcePorts).not.toHaveBeenCalled();
        expect(portInput).toHaveValue(9999);

        fireEvent.change(portInput, {target: {value: ''}});

        await waitFor(() => {
            expect(k8sMocks.getK8sResourcePorts).toHaveBeenCalledWith(
                'ctx',
                'db',
                'service',
                'mysql-svc',
            );
            expect(portInput).toHaveValue(6543);
        });

        fireEvent.click(screen.getByText('newConnection.testConnection'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'test_connection',
                expect.objectContaining({
                    request: expect.objectContaining({
                        params: expect.objectContaining({
                            k8s_port: 6543,
                        }),
                    }),
                }),
            );
        });
    });
});

describe('NewConnectionModal advanced inline K8s paths', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 15432;
        vi.mocked(invoke).mockResolvedValue('ok');
        sshMocks.loadSshConnections.mockResolvedValue([]);
        sshMocks.testSshConnection.mockResolvedValue('ok');
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        k8sMocks.getK8sContexts.mockResolvedValue(['ctx']);
        k8sMocks.getK8sNamespaces.mockResolvedValue(['db']);
        k8sMocks.getK8sResources.mockResolvedValue(['mysql-svc']);
        k8sMocks.getK8sResourcePorts.mockResolvedValue([6543]);
        k8sMocks.validateK8sPath.mockResolvedValue(undefined);
    });

    it('offers every supported resource type in the inline form', async () => {
        await openInlineK8s();
        const typeSelect = screen.getByLabelText(
            'newConnection.k8sSelectType',
        ) as HTMLSelectElement;
        expect(
            Array.from(typeSelect.options)
                .map((option) => option.value)
                .filter(Boolean),
        ).toEqual(['service', 'pod', 'deployment', 'replicaset', 'statefulset']);

        fireEvent.change(screen.getByLabelText('newConnection.chooseContext'), {
            target: {value: 'ctx'},
        });
        await waitFor(() => {
            expect(screen.getByRole('option', {name: 'db'})).toBeInTheDocument();
        });
        fireEvent.change(screen.getByLabelText('newConnection.chooseNamespace'), {
            target: {value: 'db'},
        });
        fireEvent.change(typeSelect, {target: {value: 'statefulset'}});

        await waitFor(() => {
            expect(
                k8sMocks.getK8sResources.mock.calls.some(
                    ([, , resourceType]) => resourceType === 'statefulset',
                ),
            ).toBe(true);
        });
    });

    it('fetches inline contexts once instead of eagerly loading them', async () => {
        await openInlineK8s();

        expect(k8sMocks.getK8sContexts).toHaveBeenCalledTimes(1);
    });

    it('suppresses stale namespace and resource results', async () => {
        const firstNamespaces = createDeferred<string[]>();
        const secondNamespaces = createDeferred<string[]>();
        k8sMocks.getK8sContexts.mockResolvedValue(['ctx-a', 'ctx-b']);
        k8sMocks.getK8sNamespaces.mockImplementation((context: string) =>
            context === 'ctx-a' ? firstNamespaces.promise : secondNamespaces.promise,
        );
        renderModal();
        pickEngineFromCatalogue();
        fireEvent.click(screen.getByRole('radio', {name: 'Kubernetes'}));
        fireEvent.click(screen.getByText('newConnection.createInlineK8s'));

        await waitFor(() => {
            expect(screen.getByRole('option', {name: 'ctx-a'})).toBeInTheDocument();
        });
        fireEvent.change(screen.getByLabelText('newConnection.k8sSelectType'), {
            target: {value: 'service'},
        });
        fireEvent.change(screen.getByLabelText('newConnection.chooseContext'), {
            target: {value: 'ctx-a'},
        });
        fireEvent.change(screen.getByLabelText('newConnection.chooseContext'), {
            target: {value: 'ctx-b'},
        });

        await act(async () => {
            secondNamespaces.resolve(['namespace-a', 'namespace-b']);
        });
        await act(async () => {
            firstNamespaces.resolve(['old-namespace']);
        });

        await waitFor(() => {
            expect(screen.getByRole('option', {name: 'namespace-b'})).toBeInTheDocument();
        });
        expect(screen.queryByRole('option', {name: 'old-namespace'})).not.toBeInTheDocument();

        const firstResources = createDeferred<string[]>();
        const secondResources = createDeferred<string[]>();
        k8sMocks.getK8sResources.mockImplementation((_context: string, namespace: string) =>
            namespace === 'namespace-a' ? firstResources.promise : secondResources.promise,
        );
        fireEvent.change(screen.getByLabelText('newConnection.chooseNamespace'), {
            target: {value: 'namespace-a'},
        });
        fireEvent.change(screen.getByLabelText('newConnection.chooseNamespace'), {
            target: {value: 'namespace-b'},
        });

        await act(async () => {
            secondResources.resolve(['resource-b']);
        });
        await act(async () => {
            firstResources.resolve(['resource-a']);
        });

        await waitFor(() => {
            expect(screen.getByRole('option', {name: 'resource-b'})).toBeInTheDocument();
        });
        expect(screen.queryByRole('option', {name: 'resource-a'})).not.toBeInTheDocument();
    });

    it('suppresses an inline test result after its selection is invalidated', async () => {
        const testResult = createDeferred<string>();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'test_connection' ? testResult.promise : Promise.resolve('ok'),
        );
        await openInlineK8s();
        await chooseServiceResource();

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('test_connection', expect.anything());
        });
        fireEvent.change(screen.getByLabelText('newConnection.chooseContext'), {
            target: {value: ''},
        });
        await act(async () => {
            testResult.resolve('obsolete success');
        });

        expect(screen.queryByText('obsolete success')).not.toBeInTheDocument();
    });

    it('suppresses an inline test result after the connection name changes', async () => {
        const testResult = createDeferred<string>();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'test_connection' ? testResult.promise : Promise.resolve('ok'),
        );
        await openInlineK8s();
        await chooseServiceResource();

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('test_connection', expect.anything());
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.namePlaceholder'), {
            target: {value: 'Changed while testing'},
        });
        await act(async () => {
            testResult.resolve('obsolete success');
        });

        expect(screen.queryByText('obsolete success')).not.toBeInTheDocument();
        await waitFor(() => {
            expect(screen.getByText('newConnection.testConnection')).not.toBeDisabled();
        });
    });

    it('suppresses an inline test result after an unblurred path edit', async () => {
        const testResult = createDeferred<string>();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'test_connection' ? testResult.promise : Promise.resolve('ok'),
        );
        await openInlineK8s();
        await chooseServiceResource();

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('test_connection', expect.anything());
        });
        const kubectlInput = openAdvancedSettings();
        fireEvent.change(kubectlInput, {target: {value: '/new/kubectl'}});
        await act(async () => {
            testResult.resolve('obsolete success');
        });

        expect(screen.queryByText('obsolete success')).not.toBeInTheDocument();
    });

    it('cancels pending path validation when closed before reopening', async () => {
        const validation = createDeferred<void>();
        const reopenedCredentials = createDeferred<unknown>();
        let credentialRequests = 0;
        k8sMocks.validateK8sPath.mockReturnValue(validation.promise);
        vi.mocked(invoke).mockImplementation((command) => {
            if (command !== 'get_connection_by_id') return Promise.resolve('ok');
            credentialRequests += 1;
            return credentialRequests === 1
                ? Promise.reject(new Error('use initial params'))
                : reopenedCredentials.promise;
        });
        const initialConnection = createInitialConnection({
            k8s_enabled: true,
            k8s_context: 'ctx',
            k8s_namespace: 'db',
            k8s_resource_type: 'service',
            k8s_resource_name: 'mysql-svc',
            k8s_port: 6543,
        });
        render(<ClosableModalHarness initialConnection={initialConnection} />);

        await waitFor(() => {
            expect(screen.getByRole('radio', {name: 'Kubernetes'})).toBeChecked();
        });
        const kubectlInput = openAdvancedSettings();
        fireEvent.change(kubectlInput, {target: {value: '/late/kubectl'}});
        fireEvent.blur(kubectlInput);
        fireEvent.click(screen.getByLabelText('modal-close'));

        await act(async () => {
            validation.resolve();
        });
        fireEvent.click(screen.getByText('reopen'));
        const reopenedKubectlInput = openAdvancedSettings();
        expect(reopenedKubectlInput).toHaveValue('');
        expect(k8sMocks.getK8sContexts).not.toHaveBeenCalledWith(
            expect.objectContaining({kubectl_path: '/late/kubectl'}),
        );

        await act(async () => {
            reopenedCredentials.reject(new Error('finish reopening'));
        });
    });

    it('does not let a closed edit initialization overwrite a new form', async () => {
        const credentials = createDeferred<InitialConnection>();
        const initialConnection = createInitialConnection({
            k8s_enabled: true,
            k8s_context: 'ctx',
            k8s_namespace: 'db',
            k8s_resource_type: 'service',
            k8s_resource_name: 'mysql-svc',
            k8s_port: 6543,
        });
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'get_connection_by_id' ? credentials.promise : Promise.resolve('ok'),
        );
        render(<SwitchingModalHarness initialConnection={initialConnection} />);

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('get_connection_by_id', {
                id: initialConnection.id,
            });
        });
        fireEvent.click(screen.getByLabelText('modal-close'));
        fireEvent.click(screen.getByText('open-new'));
        pickEngineFromCatalogue();
        await waitFor(() => {
            expect(screen.getByPlaceholderText('newConnection.namePlaceholder')).toHaveValue('');
        });

        await act(async () => {
            credentials.resolve(
                createInitialConnection({
                    k8s_enabled: true,
                    k8s_context: 'ctx',
                    k8s_namespace: 'db',
                    k8s_resource_type: 'service',
                    k8s_resource_name: 'mysql-svc',
                    k8s_port: 6543,
                    k8s_kubectl_path: '/stale/kubectl',
                }),
            );
        });

        expect(screen.getByRole('radio', {name: 'Kubernetes'})).not.toBeChecked();
    });

    it('suppresses a saved K8s test result after switching connections', async () => {
        const testResult = createDeferred<string>();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'test_connection' ? testResult.promise : Promise.resolve('ok'),
        );
        k8sMocks.loadK8sConnections.mockResolvedValue([
            {
                id: 'saved-a',
                name: 'Cluster A',
                context: 'ctx-a',
                namespace: 'db-a',
                resource_type: 'service',
                resource_name: 'mysql-a',
                port: 3306,
            },
            {
                id: 'saved-b',
                name: 'Cluster B',
                context: 'ctx-b',
                namespace: 'db-b',
                resource_type: 'service',
                resource_name: 'mysql-b',
                port: 3306,
            },
        ]);
        renderModal();
        pickEngineFromCatalogue();
        fireEvent.click(screen.getByRole('radio', {name: 'Kubernetes'}));

        await waitFor(() => {
            expect(screen.getByRole('option', {name: /Cluster A/})).toBeInTheDocument();
        });
        const savedConnectionSelect = screen.getByLabelText('newConnection.chooseK8s');
        fireEvent.change(savedConnectionSelect, {
            target: {value: 'saved-a'},
        });
        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('test_connection', expect.anything());
        });

        fireEvent.change(savedConnectionSelect, {
            target: {value: 'saved-b'},
        });
        await act(async () => {
            testResult.resolve('obsolete success');
        });

        expect(screen.queryByText('obsolete success')).not.toBeInTheDocument();
    });

    it('blocks Test and Save when an inline advanced path is invalid', async () => {
        k8sMocks.validateK8sPath.mockRejectedValue(new Error('invalid kubectl'));
        await openInlineK8s();

        const kubectlInput = openAdvancedSettings();
        fireEvent.change(kubectlInput, {target: {value: '/bad/kubectl'}});
        fireEvent.blur(kubectlInput);

        await waitFor(() => {
            expect(screen.getByText('invalid kubectl')).toBeInTheDocument();
        });
        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(screen.getByText('k8sConnections.pathValidationFailed')).toBeInTheDocument();
        });
        expect(invoke).not.toHaveBeenCalledWith('test_connection', expect.anything());

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => {
            expect(invoke).not.toHaveBeenCalledWith('save_connection', expect.anything());
        });
    });

    it.each([
        {
            actionLabel: 'newConnection.testConnection',
            command: 'test_connection',
        },
        {actionLabel: 'newConnection.save', command: 'update_connection'},
    ] as const)(
        'aborts $actionLabel when inline selections change during path preflight',
        async ({actionLabel, command}) => {
            const validation = createDeferred<void>();
            k8sMocks.validateK8sPath.mockReturnValue(validation.promise);
            k8sMocks.getK8sContexts.mockResolvedValue(['ctx', 'ctx-next']);
            vi.mocked(invoke).mockImplementation((invokedCommand) =>
                invokedCommand === 'get_connection_by_id'
                    ? Promise.reject(new Error('use initial params'))
                    : Promise.resolve('ok'),
            );
            renderModal(
                createInitialConnection({
                    k8s_enabled: true,
                    k8s_context: 'ctx',
                    k8s_namespace: 'db',
                    k8s_resource_type: 'service',
                    k8s_resource_name: 'mysql-svc',
                    k8s_port: 6543,
                    k8s_kubectl_path: '/opt/kubectl',
                }),
            );

            await waitFor(() => {
                expect(screen.getByRole('option', {name: 'ctx-next'})).toBeInTheDocument();
            });
            fireEvent.click(screen.getByText(actionLabel));
            await waitFor(() => {
                expect(k8sMocks.validateK8sPath).toHaveBeenCalledWith('/opt/kubectl', 'kubectl');
            });
            expect(screen.getByText('newConnection.testConnection')).toBeDisabled();
            expect(screen.getByText('newConnection.save')).toBeDisabled();

            fireEvent.change(screen.getByLabelText('newConnection.chooseContext'), {
                target: {value: 'ctx-next'},
            });
            await act(async () => {
                validation.resolve();
            });

            await waitFor(() => {
                expect(screen.getByText(actionLabel)).not.toBeDisabled();
            });
            expect(invoke).not.toHaveBeenCalledWith(command, expect.anything());
        },
    );

    it('applies paths once, resets inline selections and propagates overrides', async () => {
        await openInlineK8s();
        await chooseServiceResource();
        const portInput = screen.getByPlaceholderText('15432');
        fireEvent.change(portInput, {target: {value: '9999'}});

        const kubectlInput = openAdvancedSettings();
        fireEvent.change(kubectlInput, {target: {value: ' /opt/kubectl '}});
        fireEvent.blur(kubectlInput);

        await waitFor(() => {
            expect(k8sMocks.getK8sContexts).toHaveBeenLastCalledWith(
                expect.objectContaining({kubectl_path: '/opt/kubectl'}),
            );
        });
        const selects = screen.getAllByRole('combobox') as HTMLSelectElement[];
        expect(selects[0]).toHaveValue('');
        expect(selects[1]).toHaveValue('');
        expect(selects[2]).toHaveValue('');
        expect(selects[3]).toHaveValue('');
        expect(portInput).toHaveValue(15432);

        await chooseServiceResource();
        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'test_connection',
                expect.objectContaining({
                    request: expect.objectContaining({
                        params: expect.objectContaining({
                            k8s_kubectl_path: '/opt/kubectl',
                        }),
                    }),
                }),
            );
        });

        fillSaveFields();
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'save_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        k8s_kubectl_path: '/opt/kubectl',
                    }),
                }),
            );
        });
    }, 15_000);

    it('blocks a submission that applies paths until inline selections are remade', async () => {
        await openInlineK8s();
        await chooseServiceResource();
        const kubectlInput = openAdvancedSettings();
        fireEvent.change(kubectlInput, {target: {value: '/opt/kubectl'}});

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(screen.getByText('k8sConnections.pathSelectionReset')).toBeInTheDocument();
        });
        expect(invoke).not.toHaveBeenCalledWith('test_connection', expect.anything());

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(screen.getByText('k8sConnections.errors.contextRequired')).toBeInTheDocument();
        });
        expect(invoke).not.toHaveBeenCalledWith('test_connection', expect.anything());
    });

    it('blocks Save after blur-applied paths until selections are remade', async () => {
        await openInlineK8s();
        await chooseServiceResource();
        const kubectlInput = openAdvancedSettings();
        fireEvent.change(kubectlInput, {target: {value: '/opt/kubectl'}});
        fireEvent.blur(kubectlInput);

        await waitFor(() => {
            expect(k8sMocks.getK8sContexts).toHaveBeenLastCalledWith(
                expect.objectContaining({kubectl_path: '/opt/kubectl'}),
            );
        });
        fillSaveFields();
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(screen.getByText('k8sConnections.errors.contextRequired')).toBeInTheDocument();
        });
        expect(invoke).not.toHaveBeenCalledWith('save_connection', expect.anything());
    });

    it('preserves applied inline paths when Kubernetes is disabled and reopened', async () => {
        const view = await openInlineK8s();
        const kubectlInput = openAdvancedSettings();
        fireEvent.change(kubectlInput, {target: {value: '/opt/kubectl'}});
        fireEvent.blur(kubectlInput);

        await waitFor(() => {
            expect(k8sMocks.getK8sContexts).toHaveBeenLastCalledWith(
                expect.objectContaining({kubectl_path: '/opt/kubectl'}),
            );
        });
        fireEvent.click(screen.getByRole('radio', {name: 'newConnection.connectDirect'}));
        fillSaveFields();
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'save_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        k8s_enabled: false,
                        k8s_kubectl_path: '/opt/kubectl',
                    }),
                }),
            );
        });

        view.unmount();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'get_connection_by_id'
                ? Promise.reject(new Error('use initial params'))
                : Promise.resolve('ok'),
        );
        k8sMocks.loadK8sConnections.mockClear();
        renderModal(
            createInitialConnection({
                k8s_enabled: false,
                k8s_kubectl_path: '/opt/kubectl',
            }),
        );
        await waitFor(() => {
            expect(k8sMocks.loadK8sConnections).toHaveBeenCalledTimes(1);
        });

        fireEvent.click(screen.getByRole('radio', {name: 'Kubernetes'}));
        const reopenedKubectlInput = openAdvancedSettings();
        expect(reopenedKubectlInput).toHaveValue('/opt/kubectl');
    });

    it('locks the current session until persistence completes', async () => {
        const save = createDeferred<{id: string}>();
        const onClose = vi.fn();
        const onSave = vi.fn();
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'save_connection' ? save.promise : Promise.resolve('ok'),
        );
        render(<NewConnectionModal isOpen={true} onClose={onClose} onSave={onSave} />);
        pickEngineFromCatalogue();
        fillSaveFields();

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('save_connection', expect.anything());
        });
        expect(screen.getByPlaceholderText('newConnection.namePlaceholder')).toBeDisabled();
        fireEvent.click(screen.getByLabelText('modal-close'));
        expect(onClose).not.toHaveBeenCalled();

        await act(async () => {
            save.resolve({id: 'saved-connection'});
        });
        await waitFor(() => {
            expect(onSave).toHaveBeenCalledTimes(1);
            expect(onClose).toHaveBeenCalledTimes(1);
        });
    });

    it('does not clear an unrelated name validation error after a valid path blur', async () => {
        await openInlineK8s();

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => {
            expect(screen.getByText('newConnection.nameRequired')).toBeInTheDocument();
        });

        const kubectlInput = openAdvancedSettings();
        fireEvent.change(kubectlInput, {target: {value: '/opt/kubectl'}});
        fireEvent.blur(kubectlInput);

        await waitFor(() => {
            expect(k8sMocks.validateK8sPath).toHaveBeenCalledWith('/opt/kubectl', 'kubectl');
        });
        expect(screen.getByText('newConnection.nameRequired')).toBeInTheDocument();
    });

    it('restores and updates persisted inline path overrides', async () => {
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'get_connection_by_id'
                ? Promise.reject(new Error('use initial params'))
                : Promise.resolve('ok'),
        );
        renderModal(
            createInitialConnection({
                k8s_enabled: true,
                k8s_context: 'ctx',
                k8s_namespace: 'db',
                k8s_resource_type: 'service',
                k8s_resource_name: 'mysql-svc',
                k8s_port: 6543,
                k8s_kubectl_path: '/opt/kubectl',
                k8s_kubeconfig_path: '/tmp/kubeconfig',
            }),
        );

        await waitFor(() => {
            expect(screen.getByRole('radio', {name: 'Kubernetes'})).toBeChecked();
        });
        const kubectlInput = openAdvancedSettings();
        expect(kubectlInput).toHaveValue('/opt/kubectl');
        expect(screen.getByLabelText('k8sConnections.kubeconfigPath')).toHaveValue(
            '/tmp/kubeconfig',
        );

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        k8s_kubectl_path: '/opt/kubectl',
                        k8s_kubeconfig_path: '/tmp/kubeconfig',
                    }),
                }),
            );
        });
    });

    it('keeps saved K8s mode free of inline path overrides', async () => {
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'get_connection_by_id'
                ? Promise.reject(new Error('use initial params'))
                : Promise.resolve('ok'),
        );
        k8sMocks.loadK8sConnections.mockResolvedValue([
            {
                id: 'saved-k8s',
                name: 'Saved cluster',
                context: 'ctx',
                namespace: 'db',
                resource_type: 'service',
                resource_name: 'mysql-svc',
                port: 6543,
                kubectl_path: '/saved/kubectl',
                kubeconfig_path: '/saved/kubeconfig',
            },
        ]);
        renderModal(
            createInitialConnection({
                k8s_enabled: true,
                k8s_connection_id: 'saved-k8s',
                k8s_kubectl_path: '/stale/inline-kubectl',
                k8s_kubeconfig_path: '/stale/inline-kubeconfig',
            }),
        );

        await waitFor(() => {
            expect(screen.getByRole('radio', {name: 'Kubernetes'})).toBeChecked();
        });
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('update_connection', expect.anything());
        });

        const updateCall = vi
            .mocked(invoke)
            .mock.calls.find(([command]) => command === 'update_connection');
        const payload = updateCall?.[1] as {params: Record<string, unknown>} | undefined;
        expect(payload?.params).toMatchObject({
            k8s_enabled: true,
            k8s_connection_id: 'saved-k8s',
        });
        expect(payload?.params).not.toHaveProperty('k8s_kubectl_path');
        expect(payload?.params).not.toHaveProperty('k8s_kubeconfig_path');
        expect(k8sMocks.getK8sContexts).not.toHaveBeenCalled();
    });
});

describe('NewConnectionModal SQLite file creation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.catalogueDriver = 'sqlite';
        vi.mocked(save).mockResolvedValue('/tmp/customers');
        vi.mocked(invoke).mockImplementation((command) => {
            if (command === 'create_sqlite_file') {
                return Promise.resolve('/tmp/customers.db');
            }
            if (command === 'save_connection') {
                return Promise.resolve({id: 'sqlite-connection'});
            }
            return Promise.resolve(undefined);
        });
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
    });

    afterEach(() => {
        driverState.catalogueDriver = 'mysql';
    });

    it('creates a file and continues through the existing save flow', async () => {
        renderModal();
        pickEngineFromCatalogue();

        fireEvent.click(screen.getByText('newConnection.createSqliteFile'));

        const pathInput = await screen.findByPlaceholderText('newConnection.filePathPlaceholder');
        await waitFor(() => expect(pathInput).toHaveValue('/tmp/customers.db'));
        expect(save).toHaveBeenCalledWith({
            title: 'connections.newSqliteDatabase.dialogTitle',
            suggestedName: 'database.db',
            filters: [
                {
                    name: 'connections.newSqliteDatabase.fileType',
                    extensions: ['db', 'sqlite', 'sqlite3'],
                },
            ],
        });
        expect(invoke).toHaveBeenCalledWith('create_sqlite_file', {
            path: '/tmp/customers',
        });

        fireEvent.change(screen.getByPlaceholderText('newConnection.namePlaceholder'), {
            target: {value: 'Customers'},
        });
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'save_connection',
                expect.objectContaining({
                    name: 'Customers',
                    params: expect.objectContaining({
                        driver: 'sqlite',
                        database: '/tmp/customers.db',
                    }),
                }),
            );
        });
    });

    it('leaves the path unchanged when file creation is cancelled', async () => {
        vi.mocked(save).mockResolvedValue(null);
        renderModal();
        pickEngineFromCatalogue();

        fireEvent.click(screen.getByText('newConnection.createSqliteFile'));

        await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
        expect(invoke).not.toHaveBeenCalledWith('create_sqlite_file', expect.anything());
        expect(screen.getByPlaceholderText('newConnection.filePathPlaceholder')).toHaveValue('');
    });

    it('shows an error when the SQLite file cannot be created', async () => {
        vi.mocked(invoke).mockRejectedValue(new Error('permission denied'));
        renderModal();
        pickEngineFromCatalogue();

        fireEvent.click(screen.getByText('newConnection.createSqliteFile'));

        expect(
            await screen.findByText('connections.newSqliteDatabase.error: permission denied'),
        ).toBeInTheDocument();
        expect(screen.getByPlaceholderText('newConnection.filePathPlaceholder')).toHaveValue('');
    });
});

describe('NewConnectionModal SSL mode options (issue #614)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
    });

    // Regression test for issue #614: the SSL mode dropdown used to branch on
    // `driver === "postgres"` literally, so a non-builtin driver whose manifest
    // declares the postgres SQL dialect (e.g. the standalone PostgreSQL plugin,
    // id "postgresql") fell into the MySQL-style branch instead. The plugin's
    // own `needs_tls()` only recognizes the Postgres-style hyphenated values
    // ("require"/"verify-ca"/"verify-full"), so a connection saved with the
    // MySQL-style "required"/"verify_ca" would silently connect in cleartext.
    it("shows Postgres-style SSL mode options for a non-'postgres' driver with sql_dialect: postgres", async () => {
        renderModal(createInitialConnection({driver: 'postgresql'}));

        fireEvent.click(screen.getByText('SSL'));

        const select = screen.getByLabelText('select');
        const optionValues = Array.from(select.querySelectorAll('option'))
            .map((o) => o.getAttribute('value'))
            .filter((v) => v !== '');
        expect(optionValues).toEqual([
            'disable',
            'allow',
            'prefer',
            'require',
            'verify-ca',
            'verify-full',
        ]);
        expect(select).toHaveValue('prefer');
    });

    it('still shows MySQL-style SSL mode options for the mysql driver', async () => {
        renderModal(createInitialConnection({driver: 'mysql'}));

        fireEvent.click(screen.getByText('SSL'));

        const select = screen.getByLabelText('select');
        const optionValues = Array.from(select.querySelectorAll('option'))
            .map((o) => o.getAttribute('value'))
            .filter((v) => v !== '');
        expect(optionValues).toEqual([
            'disabled',
            'preferred',
            'required',
            'verify_ca',
            'verify_identity',
        ]);
    });

    // Regression test for issue #614: the host/port grid also branched on
    // `driver === "postgres"` literally, so a non-builtin driver whose
    // manifest declares the postgres SQL dialect got a 3-column grid instead
    // of the 4-column grid the builtin driver got for the same two fields —
    // a real (if purely visual) layout inconsistency between the builtin and
    // the plugin, not just a cosmetic no-op.
    it("uses a 4-column host/port grid for a non-'postgres' driver with sql_dialect: postgres, same as the builtin", () => {
        renderModal(createInitialConnection({driver: 'postgresql'}));

        const hostInput = screen.getByPlaceholderText('localhost');
        const grid = hostInput.closest('.grid');
        expect(grid).not.toBeNull();
        expect(grid).toHaveClass('grid-cols-4');
    });

    it('uses a 3-column host/port grid for the mysql driver', () => {
        renderModal(createInitialConnection({driver: 'mysql'}));

        const hostInput = screen.getByPlaceholderText('localhost');
        const grid = hostInput.closest('.grid');
        expect(grid).not.toBeNull();
        expect(grid).toHaveClass('grid-cols-3');
    });
});

describe('NewConnectionModal driver-declared SSL modes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'list_databases' ? [] : 'ok',
        );
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    });

    afterEach(() => {
        driverState.catalogueDriver = 'mysql';
    });

    function sslModeSelect(): HTMLSelectElement {
        fireEvent.click(screen.getByText('SSL'));
        return screen.getByLabelText('select') as HTMLSelectElement;
    }

    function optionsOf(select: HTMLSelectElement): Array<[string | null, string | null]> {
        return Array.from(select.querySelectorAll('option'))
            .filter((option) => option.getAttribute('value') !== '')
            .map((option) => [option.getAttribute('value'), option.textContent]);
    }

    function testedParams(): Record<string, unknown> | undefined {
        const args = invokeArgs('test_connection') as
            {request: {params: Record<string, unknown>}} | undefined;
        return args?.request.params;
    }

    async function renderSaved(params: Partial<InitialConnectionParams>) {
        renderModal(createInitialConnection({driver: 'olap-http', ...params}));
        await waitFor(() =>
            expect(screen.getByPlaceholderText('localhost')).toHaveValue(params.host),
        );
    }

    async function pasteUrl(value: string) {
        const input = await screen.findByPlaceholderText('olap://default@localhost:8123/default');
        fireEvent.change(input, {target: {value}});
    }

    it('offers only the declared modes, selects the declared default and suggests no verifying mode', async () => {
        await renderSaved({host: 'analytics.example'});

        const select = sslModeSelect();
        expect(optionsOf(select)).toEqual([
            ['disable', 'newConnection.sslModes.disable'],
            ['require', 'newConnection.sslModes.require'],
        ]);
        expect(select).toHaveValue('disable');
        expect(screen.queryByText('newConnection.sslUnverifiedRemoteHint')).not.toBeInTheDocument();
    });

    it('shows the certificate fields on first open when the declared default uses TLS', () => {
        driverState.catalogueDriver = 'verified-only';
        renderModal();
        pickEngineFromCatalogue();

        expect(sslModeSelect()).toHaveValue('verify-full');
        expect(screen.getByPlaceholderText('/path/to/ca-cert.pem')).toBeInTheDocument();
        expect(screen.getByPlaceholderText('/path/to/client-cert.pem')).toBeInTheDocument();
        expect(screen.getByPlaceholderText('/path/to/client-key.pem')).toBeInTheDocument();
    });

    it('hides the certificate fields on first open when the declared default is off', () => {
        driverState.catalogueDriver = 'olap-http';
        renderModal();
        pickEngineFromCatalogue();

        expect(sslModeSelect()).toHaveValue('disable');
        expect(screen.queryByPlaceholderText('/path/to/ca-cert.pem')).not.toBeInTheDocument();
    });

    it('sends the declared default when no mode was picked', async () => {
        await renderSaved({host: 'analytics.example'});

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => expect(testedParams()).toBeDefined());
        expect(testedParams()).toMatchObject({ssl_mode: 'disable'});

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => expect(updateConnectionPayload()).toBeDefined());
        expect(updateConnectionPayload()).toMatchObject({ssl_mode: 'disable'});
    });

    it('keeps a saved mode, including one the driver does not declare', async () => {
        await renderSaved({host: 'h', ssl_mode: 'required'});

        const select = sslModeSelect();
        expect(optionsOf(select)).toEqual([
            ['disable', 'newConnection.sslModes.disable'],
            ['require', 'newConnection.sslModes.require'],
            ['required', 'newConnection.sslModeSaved'],
        ]);
        expect(select).toHaveValue('required');

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => expect(updateConnectionPayload()).toBeDefined());
        expect(updateConnectionPayload()).toMatchObject({ssl_mode: 'required'});
    });

    it('selects and tests the TLS mode of a pasted URL', async () => {
        await renderSaved({host: 'h'});

        await pasteUrl('olap://analytics.example:8443/default?secure=true');
        expect(sslModeSelect()).toHaveValue('require');

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => expect(testedParams()).toBeDefined());
        expect(testedParams()).toMatchObject({
            driver: 'olap-http',
            host: 'analytics.example',
            port: 8443,
            ssl_mode: 'require',
        });
    });

    it('turns TLS off for an explicit off value', async () => {
        await renderSaved({host: 'h', ssl_mode: 'require'});

        await pasteUrl('olap://analytics.example:8123/default?ssl=false');
        // A save started while the import reloads the databases is dropped.
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('list_databases', expect.anything()),
        );
        expect(sslModeSelect()).toHaveValue('disable');

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => expect(updateConnectionPayload()).toBeDefined());
        expect(updateConnectionPayload()).toMatchObject({ssl_mode: 'disable'});
    });

    it('reports an unrecognized TLS value and keeps the saved mode', async () => {
        await renderSaved({host: 'h', ssl_mode: 'require'});

        await pasteUrl('olap://analytics.example:8443/default?secure=maybe');
        expect(
            await screen.findByText('newConnection.connectionStringSslUnsupported'),
        ).toBeInTheDocument();

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => expect(updateConnectionPayload()).toBeDefined());
        expect(updateConnectionPayload()).toMatchObject({host: 'h', ssl_mode: 'require'});
    });
});

// Simulates a driver plugin (e.g. SQL Server "Use Windows Authentication")
// contributing to `connection-modal.extra_fields` and toggling the host
// username/password inputs through `setCredentialFieldsHidden`.
interface CredentialToggleContext {
    extra?: Record<string, string>;
    setExtraField?: (key: string, value: string) => void;
    credentialFieldsHidden?: boolean;
    setCredentialFieldsHidden?: (hidden: boolean) => void;
}

function PluginCredentialToggle({context}: SlotComponentProps) {
    const c = context as CredentialToggleContext;
    return (
        <label>
            <input
                type="checkbox"
                aria-label="plugin-integrated-auth"
                checked={c.credentialFieldsHidden === true}
                onChange={(e) => {
                    c.setExtraField?.('integrated_auth', e.target.checked ? 'true' : '');
                    c.setCredentialFieldsHidden?.(e.target.checked);
                }}
            />
            plugin-integrated-auth
            <span data-testid="plugin-extra">{JSON.stringify(c.extra ?? {})}</span>
        </label>
    );
}

function registryWith(contribution: SlotContribution): PluginSlotRegistryType {
    return {
        contributions: [contribution],
        register: () => () => {},
        registerAll: () => () => {},
        getSlotContributions: (slot) => (slot === contribution.slot ? [contribution] : []),
    };
}

function updateConnectionPayload(): Record<string, unknown> | undefined {
    const call = vi.mocked(invoke).mock.calls.find(([command]) => command === 'update_connection');
    return (call?.[1] as {params: Record<string, unknown>} | undefined)?.params;
}

function renderModalWithCredentialToggle(initialConnection?: InitialConnection) {
    const registry = registryWith({
        pluginId: 'sqlserver',
        slot: 'connection-modal.extra_fields',
        component: PluginCredentialToggle,
    });
    return render(
        <PluginSlotContext.Provider value={registry}>
            <NewConnectionModal
                isOpen={true}
                onClose={vi.fn()}
                onSave={vi.fn()}
                initialConnection={initialConnection}
            />
        </PluginSlotContext.Provider>,
    );
}

describe('NewConnectionModal extra_fields slot credential toggle', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // A connection-string import refreshes the database list.
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'list_databases' ? [] : 'ok',
        );
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    });

    it('exposes the toggle to the slot and starts with the login inputs visible', async () => {
        renderModalWithCredentialToggle(createInitialConnection({driver: 'mysql', username: 'sa'}));

        const toggle = (await screen.findByLabelText('plugin-integrated-auth')) as HTMLInputElement;
        expect(toggle.checked).toBe(false);
        expect(
            screen.getByPlaceholderText('newConnection.usernamePlaceholder'),
        ).toBeInTheDocument();
        expect(screen.getByText('newConnection.password')).toBeInTheDocument();
    });

    it('hides and clears username/password when the plugin asks, and restores them empty', async () => {
        renderModalWithCredentialToggle(
            createInitialConnection({
                driver: 'mysql',
                username: 'sa',
                password: 'secret',
            }),
        );

        const username = (await screen.findByPlaceholderText(
            'newConnection.usernamePlaceholder',
        )) as HTMLInputElement;
        await waitFor(() => expect(username).toHaveValue('sa'));
        expect(screen.getByPlaceholderText('newConnection.passwordPlaceholder')).toHaveValue(
            'secret',
        );

        fireEvent.click(screen.getByLabelText('plugin-integrated-auth'));

        expect(
            screen.queryByPlaceholderText('newConnection.usernamePlaceholder'),
        ).not.toBeInTheDocument();
        expect(screen.queryByText('newConnection.password')).not.toBeInTheDocument();
        expect((screen.getByLabelText('plugin-integrated-auth') as HTMLInputElement).checked).toBe(
            true,
        );

        fireEvent.click(screen.getByLabelText('plugin-integrated-auth'));

        // Hiding cleared both values, so a stale login never comes back. An
        // empty password on an existing connection shows the masked placeholder.
        expect(screen.getByPlaceholderText('newConnection.usernamePlaceholder')).toHaveValue('');
        expect(screen.getByText('newConnection.password')).toBeInTheDocument();
        expect(screen.getByPlaceholderText('••••••••')).toHaveValue('');
    });

    it('sends the explicit empty password on save while the inputs are hidden', async () => {
        renderModalWithCredentialToggle(
            createInitialConnection({
                driver: 'mysql',
                username: 'sa',
                password: 'secret',
                save_in_keychain: true,
            }),
        );
        const username = await screen.findByPlaceholderText('newConnection.usernamePlaceholder');
        await waitFor(() => expect(username).toHaveValue('sa'));

        fireEvent.click(screen.getByLabelText('plugin-integrated-auth'));
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('update_connection', expect.anything());
        });
        // "" (not an omitted field) tells the backend to drop the stored secret.
        expect(updateConnectionPayload()).toMatchObject({
            username: '',
            password: '',
            extra: {integrated_auth: 'true'},
        });
    });

    it('still omits an untouched empty password on save while the inputs are visible', async () => {
        renderModalWithCredentialToggle(
            createInitialConnection({
                driver: 'mysql',
                username: 'sa',
                save_in_keychain: true,
            }),
        );
        const username = await screen.findByPlaceholderText('newConnection.usernamePlaceholder');
        await waitFor(() => expect(username).toHaveValue('sa'));

        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('update_connection', expect.anything());
        });
        expect(updateConnectionPayload()).toMatchObject({username: 'sa'});
        expect(updateConnectionPayload()).not.toHaveProperty('password');
    });

    it('keeps TLS verification when an edit imports a URL with no SSL option', async () => {
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssl_mode: 'verify_identity',
            }),
        );
        const input = await screen.findByPlaceholderText(
            'newConnection.connectionStringPlaceholder',
        );
        fireEvent.change(input, {
            target: {value: 'mysql://root:secret@db.example.com:3306/shop'},
        });
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('update_connection', expect.anything()),
        );
        expect(updateConnectionPayload()).toMatchObject({ssl_mode: 'verify_identity'});
    });

    it('clears MySQL TLS-only options when an imported URL disables TLS', async () => {
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssl_mode: 'required',
                enable_cleartext_plugin: true,
                use_iam_auth: true,
            }),
        );
        const input = await screen.findByPlaceholderText(
            'newConnection.connectionStringPlaceholder',
        );
        fireEvent.change(input, {
            target: {value: 'jdbc:mysql://db.example.com:3306/shop?sslMode=DISABLED'},
        });
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('update_connection', expect.anything()),
        );
        expect(updateConnectionPayload()).toMatchObject({
            ssl_mode: 'disabled',
            enable_cleartext_plugin: false,
            use_iam_auth: false,
        });
    });

    it('ignores the login of an imported connection string while the inputs are hidden', async () => {
        renderModalWithCredentialToggle(
            createInitialConnection({
                driver: 'mysql',
                username: 'sa',
                password: 'secret',
            }),
        );
        const username = await screen.findByPlaceholderText('newConnection.usernamePlaceholder');
        await waitFor(() => expect(username).toHaveValue('sa'));
        fireEvent.click(screen.getByLabelText('plugin-integrated-auth'));

        fireEvent.change(screen.getByPlaceholderText('newConnection.connectionStringPlaceholder'), {
            target: {value: 'mysql://imported:pw@db.example.com:3307/shop'},
        });

        // Host/port are imported, the login is not, and the inputs stay hidden.
        await waitFor(() =>
            expect(screen.getByPlaceholderText('localhost')).toHaveValue('db.example.com'),
        );
        expect(
            screen.queryByPlaceholderText('newConnection.usernamePlaceholder'),
        ).not.toBeInTheDocument();

        fireEvent.click(screen.getByLabelText('plugin-integrated-auth'));
        expect(screen.getByPlaceholderText('newConnection.usernamePlaceholder')).toHaveValue('');
        expect(screen.getByPlaceholderText('••••••••')).toHaveValue('');
    });

    it('drops the plugin extra fields and restores the login inputs when an import switches driver', async () => {
        renderModalWithCredentialToggle(createInitialConnection({driver: 'mysql', username: 'sa'}));
        await screen.findByPlaceholderText('newConnection.usernamePlaceholder');
        fireEvent.click(screen.getByLabelText('plugin-integrated-auth'));
        expect(screen.getByTestId('plugin-extra')).toHaveTextContent('{"integrated_auth":"true"}');

        fireEvent.change(screen.getByPlaceholderText('newConnection.connectionStringPlaceholder'), {
            target: {
                value: 'postgresql://pguser:pgpw@pg.example.com:5432/analytics',
            },
        });

        // The driver switch resets the flag, so the imported login is applied.
        await waitFor(() =>
            expect(screen.getByPlaceholderText('newConnection.usernamePlaceholder')).toHaveValue(
                'pguser',
            ),
        );
        expect((screen.getByLabelText('plugin-integrated-auth') as HTMLInputElement).checked).toBe(
            false,
        );
        expect(screen.getByTestId('plugin-extra')).toHaveTextContent('{}');
    });
});

describe('NewConnectionModal PostgreSQL multi-database opt-in', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(invoke).mockResolvedValue('ok');
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    });

    it('shows the single Database field (not the Databases tab) for a single-database PostgreSQL connection', () => {
        // A saved PG connection with a plain string database must NOT be treated
        // as opted into multi-database mode — the Database field stays editable
        // and the Databases tab is hidden .
        renderModal(createInitialConnection({driver: 'postgresql', database: 'mydb'}));

        // Database field label is present (editable single-database field).
        expect(screen.getByText('newConnection.dbName')).toBeInTheDocument();
        // The Databases tab is NOT in the tab bar.
        expect(screen.queryByText('newConnection.selectDatabases')).not.toBeInTheDocument();
        // The opt-in checkbox is present and unchecked.
        const checkbox = screen.getByLabelText('newConnection.browseMultipleDatabases', {
            exact: false,
        });
        expect((checkbox as HTMLInputElement).checked).toBe(false);
    });

    it('shows the Databases tab (not the single Database field) for an all-databases PostgreSQL connection', async () => {
        // A saved PG connection with database: "" (all-databases mode) IS opted in.
        // The edit-load effect sets optedIntoSchemaMultiDb asynchronously, so wait.
        renderModal(createInitialConnection({driver: 'postgresql', database: ''}));

        await waitFor(() => {
            expect(screen.getByText('newConnection.selectDatabases')).toBeInTheDocument();
        });
        expect(screen.queryByText('newConnection.dbName')).not.toBeInTheDocument();
        const checkbox = screen.getByLabelText('newConnection.browseMultipleDatabases', {
            exact: false,
        });
        expect((checkbox as HTMLInputElement).checked).toBe(true);
    });

    it('opts a single-database PostgreSQL connection into multi-database mode via the checkbox', () => {
        renderModal(createInitialConnection({driver: 'postgresql', database: 'mydb'}));

        const checkbox = screen.getByLabelText('newConnection.browseMultipleDatabases', {
            exact: false,
        });
        expect((checkbox as HTMLInputElement).checked).toBe(false);

        fireEvent.click(checkbox);

        // After opting in: the single Database field hides and the Databases tab appears.
        expect((checkbox as HTMLInputElement).checked).toBe(true);
        expect(screen.queryByText('newConnection.dbName')).not.toBeInTheDocument();
        expect(screen.getByText('newConnection.selectDatabases')).toBeInTheDocument();
    });

    it('does not show the opt-in checkbox for a non-schema-based driver (MySQL mock has no schemas capability)', () => {
        // The MySQL test driver omits `schemas`, so it is neither flat-multi-db-
        // capable nor schema-based-multi-db-capable — a single-database driver in
        // this harness. The opt-in checkbox must not appear for it (only
        // schema-based drivers get the checkbox).
        renderModal(createInitialConnection({driver: 'mysql', database: 'shop'}));

        expect(screen.queryByText('newConnection.browseMultipleDatabases')).not.toBeInTheDocument();
    });
});

describe('NewConnectionModal keychain default', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 3306;
        vi.mocked(invoke).mockImplementation((command) => {
            if (command === 'save_connection') {
                return Promise.resolve({
                    id: 'new-connection',
                    params: {save_in_keychain: true},
                });
            }
            return Promise.resolve(undefined);
        });
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    });

    function keychainCheckbox() {
        return screen.getByRole('checkbox', {name: 'newConnection.saveKeychain'});
    }

    it('defaults a new connection to the keychain and keeps it on when the driver changes', () => {
        renderModal();
        pickEngineFromCatalogue();

        expect(keychainCheckbox()).toBeChecked();
        expect(
            screen.queryByText('newConnection.secretsStoredInPlainText'),
        ).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', {name: 'newConnection.changeDatabase'}));
        pickEngineFromCatalogue();

        expect(keychainCheckbox()).toBeChecked();
        expect(
            screen.queryByText('newConnection.secretsStoredInPlainText'),
        ).not.toBeInTheDocument();
    });

    it('warns that secrets are stored in plain text when the keychain is turned off', () => {
        renderModal();
        pickEngineFromCatalogue();

        fireEvent.click(keychainCheckbox());

        expect(keychainCheckbox()).not.toBeChecked();
        expect(screen.getByText('newConnection.secretsStoredInPlainText')).toBeInTheDocument();
    });

    it('saves a new connection with the keychain enabled', async () => {
        renderModal();
        pickEngineFromCatalogue();

        fireEvent.change(screen.getByPlaceholderText('newConnection.namePlaceholder'), {
            target: {value: 'Local'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.dbNamePlaceholder'), {
            target: {value: 'shop'},
        });
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'save_connection',
                expect.objectContaining({
                    params: expect.objectContaining({save_in_keychain: true}),
                }),
            );
        });
        expect(alertMocks.showAlert).not.toHaveBeenCalled();
    });

    it('tells the user when a save fell back to plain text', async () => {
        vi.mocked(invoke).mockImplementation((command) => {
            if (command === 'save_connection') {
                return Promise.resolve({
                    id: 'new-connection',
                    params: {save_in_keychain: false},
                });
            }
            return Promise.resolve(undefined);
        });
        renderModal();
        pickEngineFromCatalogue();

        fireEvent.change(screen.getByPlaceholderText('newConnection.namePlaceholder'), {
            target: {value: 'Local'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.dbNamePlaceholder'), {
            target: {value: 'shop'},
        });
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(alertMocks.showAlert).toHaveBeenCalledWith(
                'newConnection.secretsStoredInPlainText',
                {kind: 'warning'},
            );
        });
    });

    it('switches between host/port and Unix socket endpoint modes', async () => {
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'get_connection_by_id'
                ? Promise.reject(new Error('use initial params'))
                : Promise.resolve('ok'),
        );
        renderModal(
            createInitialConnection({
                host: 'db.internal',
                port: 3306,
                unix_socket_path: '/var/run/mysqld/mysqld.sock',
                ssh_enabled: true,
            }),
        );

        const socketInput = await screen.findByDisplayValue('/var/run/mysqld/mysqld.sock');
        expect(screen.queryByPlaceholderText('localhost')).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('3306')).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'newConnection.socketPath'})).toHaveAttribute(
            'aria-pressed',
            'true',
        );

        fireEvent.click(
            screen.getByRole('button', {
                name: 'newConnection.host / newConnection.port',
            }),
        );

        expect(screen.getByPlaceholderText('localhost')).toHaveValue('db.internal');
        expect(screen.getByPlaceholderText('3306')).toHaveValue(3306);
        expect(socketInput).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', {name: 'newConnection.socketPath'}));

        expect(screen.getByDisplayValue('/var/run/mysqld/mysqld.sock')).toBeInTheDocument();
        expect(screen.queryByPlaceholderText('localhost')).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('3306')).not.toBeInTheDocument();
    });

    it('hides the socket endpoint selector when AWS SSM tunnel is active', async () => {
        vi.mocked(invoke).mockImplementation((command) =>
            command === 'get_connection_by_id'
                ? Promise.reject(new Error('use initial params'))
                : Promise.resolve('ok'),
        );
        renderModal(
            createInitialConnection({
                host: 'db.internal',
                port: 3306,
                unix_socket_path: '/var/run/mysqld/mysqld.sock',
                ssm_enabled: true,
            }),
        );

        // When SSM is enabled (TCP-only forward), canUseSocket is false,
        // so the socket selector must be hidden and Host/Port must be visible
        expect(
            screen.queryByRole('button', {name: 'newConnection.socketPath'}),
        ).not.toBeInTheDocument();
        expect(screen.getByPlaceholderText('localhost')).toBeInTheDocument();
    });

    it('omits hidden unix_socket_path from list_databases when socket mode is inactive', async () => {
        let listDatabasesParams: Record<string, unknown> | undefined;
        vi.mocked(invoke).mockImplementation(async (command, args) => {
            if (command === 'list_databases') {
                const req = args as {request?: {params?: Record<string, unknown>}};
                listDatabasesParams = req.request?.params;
                return ['app_db'];
            }
            if (command === 'get_connection_by_id') {
                throw new Error('use initial params');
            }
            return 'ok';
        });

        renderModal(
            createInitialConnection({
                driver: 'mysql',
                host: 'db.internal',
                port: 3306,
                unix_socket_path: '/tmp/old.sock',
            }),
        );

        expect(
            screen.queryByRole('button', {name: 'newConnection.socketPath'}),
        ).not.toBeInTheDocument();

        fireEvent.click(await screen.findByText('newConnection.loadDatabases'));

        await waitFor(() => {
            expect(listDatabasesParams).toBeDefined();
        });
        expect(listDatabasesParams?.host).toBe('db.internal');
        expect(listDatabasesParams).not.toHaveProperty('unix_socket_path');
    });

    it('omits hidden unix_socket_path from initial edit-time list_databases discovery', async () => {
        let listDatabasesParams: Record<string, unknown> | undefined;
        vi.mocked(invoke).mockImplementation(async (command, args) => {
            if (command === 'list_databases') {
                const req = args as {request?: {params?: Record<string, unknown>}};
                listDatabasesParams = req.request?.params;
                return ['analytics', 'reporting'];
            }
            if (command === 'get_connection_by_id') {
                throw new Error('use initial params');
            }
            return 'ok';
        });

        driverState.multiDatabase = true;
        try {
            renderModal(
                createInitialConnection({
                    driver: 'mysql',
                    host: 'db.internal',
                    port: 3306,
                    database: ['analytics'],
                    unix_socket_path: '/tmp/old.sock',
                }),
            );

            await waitFor(() => {
                expect(listDatabasesParams).toBeDefined();
            });
            expect(listDatabasesParams).not.toHaveProperty('unix_socket_path');
        } finally {
            driverState.multiDatabase = false;
        }
    });

    it('preserves unix_socket_path in list_databases when SSH tunnel is active', async () => {
        let listDatabasesParams: Record<string, unknown> | undefined;
        vi.mocked(invoke).mockImplementation(async (command, args) => {
            if (command === 'list_databases') {
                const req = args as {request?: {params?: Record<string, unknown>}};
                listDatabasesParams = req.request?.params;
                return ['app_db'];
            }
            if (command === 'get_connection_by_id') {
                throw new Error('use initial params');
            }
            return 'ok';
        });

        renderModal(
            createInitialConnection({
                driver: 'mysql',
                host: 'db.internal',
                port: 3306,
                unix_socket_path: '/var/run/mysqld/mysqld.sock',
                ssh_enabled: true,
            }),
        );

        fireEvent.click(await screen.findByText('newConnection.loadDatabases'));

        await waitFor(() => {
            expect(listDatabasesParams).toBeDefined();
        });
        expect(listDatabasesParams?.unix_socket_path).toBe('/var/run/mysqld/mysqld.sock');
    });

    it('omits unix_socket_path from list_databases when connection string import switches back to host/port', async () => {
        let listDatabasesParams: Record<string, unknown> | undefined;
        vi.mocked(invoke).mockImplementation(async (command, args) => {
            if (command === 'list_databases') {
                const req = args as {request?: {params?: Record<string, unknown>}};
                listDatabasesParams = req.request?.params;
                return ['shop'];
            }
            if (command === 'get_connection_by_id') {
                throw new Error('use initial params');
            }
            return 'ok';
        });

        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssh_enabled: true,
                unix_socket_path: '/var/run/mysqld/mysqld.sock',
            }),
        );

        const input = await screen.findByPlaceholderText(
            'newConnection.connectionStringPlaceholder',
        );
        fireEvent.change(input, {
            target: {value: 'mysql://root:pw@db2.example.com:3306/shop'},
        });

        await waitFor(() => {
            expect(listDatabasesParams).toBeDefined();
        });
        expect(listDatabasesParams?.host).toBe('db2.example.com');
        expect(listDatabasesParams).not.toHaveProperty('unix_socket_path');
    });

    it('sends the SSH Docker container target with list_databases', async () => {
        let listDatabasesParams: Record<string, unknown> | undefined;
        vi.mocked(invoke).mockImplementation(async (command, args) => {
            if (command === 'list_databases') {
                const req = args as {request?: {params?: Record<string, unknown>}};
                listDatabasesParams = req.request?.params;
                return ['app_db'];
            }
            if (command === 'get_connection_by_id') {
                throw new Error('use initial params');
            }
            return 'ok';
        });

        renderModal(
            createInitialConnection({
                driver: 'mysql',
                // The Docker target replaces the host, so it may stay empty.
                host: '',
                port: 3306,
                ssh_enabled: true,
                docker_container: 'app-db-1',
                docker_network: 'backend',
            }),
        );

        fireEvent.click(await screen.findByText('newConnection.loadDatabases'));

        await waitFor(() => {
            expect(listDatabasesParams).toBeDefined();
        });
        expect(listDatabasesParams?.docker_container).toBe('app-db-1');
        expect(listDatabasesParams?.docker_network).toBe('backend');
    });

    it('keeps the Docker section collapsed until opened', async () => {
        renderModal(createInitialConnection({driver: 'mysql', ssh_enabled: true}));

        fireEvent.click(await screen.findByText('SSH'));
        const toggle = await screen.findByRole('button', {name: /newConnection.docker/});
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(screen.queryByPlaceholderText('myapp-postgres-1')).not.toBeInTheDocument();

        fireEvent.click(toggle);
        expect(toggle).toHaveAttribute('aria-expanded', 'true');
        expect(screen.getByPlaceholderText('myapp-postgres-1')).toBeInTheDocument();
    });

    it('opens the Docker section for a saved Docker target', async () => {
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssh_enabled: true,
                docker_container: 'app-db-1',
            }),
        );

        fireEvent.click(await screen.findByText('SSH'));
        expect(await screen.findByDisplayValue('app-db-1')).toBeInTheDocument();
    });

    it('offers Docker targets only to local administrators', async () => {
        localAdmin.mockReturnValue(false);
        try {
            renderModal(createInitialConnection({driver: 'mysql', ssh_enabled: true}));
            fireEvent.click(await screen.findByText('SSH'));
            expect(
                screen.queryByRole('button', {name: /newConnection.docker$/}),
            ).not.toBeInTheDocument();
        } finally {
            localAdmin.mockReturnValue(true);
        }
    });

    it('does not save a container name and a Compose service together', async () => {
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssh_enabled: true,
                ssh_host: 'bastion',
                ssh_user: 'deploy',
                ssh_port: 22,
                docker_container: 'app-db-1',
                docker_compose_service: 'db',
            }),
        );
        await screen.findByDisplayValue('app-db-1');
        fireEvent.click(screen.getByText('newConnection.save'));

        expect(await screen.findByText('newConnection.dockerSelectorConflict')).toBeInTheDocument();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(invoke).not.toHaveBeenCalledWith('update_connection', expect.anything());
    });

    it('drops detected containers once the SSH login changes', async () => {
        sshMocks.listDockerContainers.mockResolvedValue([
            {
                name: 'cache',
                image: 'redis:7',
                compose_project: null,
                compose_service: null,
                ports: [6379],
                networks: ['bridge'],
            },
        ]);
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                ssh_enabled: true,
                ssh_host: 'bastion',
                ssh_user: 'deploy',
                ssh_port: 22,
            }),
        );
        fireEvent.click(await screen.findByText('SSH'));
        fireEvent.click(await screen.findByRole('button', {name: /newConnection.docker$/}));
        fireEvent.click(screen.getByRole('button', {name: /newConnection.dockerDetect/}));
        await screen.findByRole('list', {name: 'newConnection.dockerDetected'});

        fireEvent.change(screen.getByDisplayValue('bastion'), {target: {value: 'other-host'}});

        expect(
            screen.queryByRole('list', {name: 'newConnection.dockerDetected'}),
        ).not.toBeInTheDocument();
    });

    it('detects containers and fills a Compose selection', async () => {
        sshMocks.listDockerContainers.mockResolvedValue([
            {
                name: 'cache',
                image: 'redis:7',
                compose_project: null,
                compose_service: null,
                ports: [6379],
                networks: ['bridge'],
            },
            {
                name: 'myapp-db-1',
                image: 'postgres:17',
                compose_project: 'myapp',
                compose_service: 'db',
                ports: [5432],
                networks: ['myapp_default'],
            },
        ]);
        renderModal(
            createInitialConnection({
                driver: 'mysql',
                port: 5432,
                ssh_enabled: true,
                ssh_host: 'bastion',
                ssh_user: 'deploy',
                ssh_port: 22,
            }),
        );

        fireEvent.click(await screen.findByText('SSH'));
        fireEvent.click(await screen.findByRole('button', {name: /newConnection.docker$/}));
        fireEvent.click(screen.getByRole('button', {name: /newConnection.dockerDetect/}));

        const list = await screen.findByRole('list', {name: 'newConnection.dockerDetected'});
        const options = within(list).getAllByRole('button');
        // The container exposing the database port is listed first.
        expect(options[0]).toHaveTextContent('myapp/db');
        expect(sshMocks.listDockerContainers).toHaveBeenCalledWith(
            expect.objectContaining({host: 'bastion', user: 'deploy'}),
            expect.anything(),
        );

        const filter = screen.getByRole('searchbox', {name: 'newConnection.dockerFilter'});
        fireEvent.change(filter, {target: {value: 'REDIS'}});
        expect(
            within(list)
                .getAllByRole('button')
                .map((option) => option.textContent),
        ).toEqual([expect.stringContaining('cache')]);
        fireEvent.change(filter, {target: {value: 'nothing-here'}});
        expect(screen.getByText('newConnection.dockerNoMatch')).toBeInTheDocument();
        fireEvent.change(filter, {target: {value: ''}});

        const filteredList = screen.getByRole('list', {name: 'newConnection.dockerDetected'});
        const all = within(filteredList).getAllByRole('button');
        fireEvent.click(all[0]);
        expect(all[0]).toHaveAttribute('aria-pressed', 'true');
        expect(screen.getByPlaceholderText('myapp')).toHaveValue('myapp');
        expect(screen.getByPlaceholderText('postgres')).toHaveValue('db');
        expect(screen.getByPlaceholderText('myapp-postgres-1')).toHaveValue('');
    });

    it('uses a local Docker relay on the Direct route', async () => {
        sshMocks.listDockerContainers.mockResolvedValue([
            {
                name: 'local-db',
                image: 'postgres:17',
                compose_project: null,
                compose_service: null,
                ports: [5432],
                networks: ['bridge'],
            },
        ]);
        let listDatabasesParams: Record<string, unknown> | undefined;
        vi.mocked(invoke).mockImplementation(async (command, args) => {
            if (command === 'list_databases') {
                const req = args as {request?: {params?: Record<string, unknown>}};
                listDatabasesParams = req.request?.params;
                return ['postgres'];
            }
            if (command === 'get_connection_by_id') {
                throw new Error('use initial params');
            }
            return 'ok';
        });
        renderModal(createInitialConnection({driver: 'mysql', host: '', port: 5432}));

        expect(screen.getByRole('radio', {name: 'newConnection.connectDirect'})).toBeChecked();
        fireEvent.click(await screen.findByRole('button', {name: /newConnection.docker$/}));
        expect(screen.getByText('newConnection.dockerHintLocal')).toBeInTheDocument();
        expect(screen.queryByText('newConnection.dockerNetwork')).not.toBeInTheDocument();
        expect(screen.getByRole('radio', {name: 'newConnection.dockerRelayExec'})).toBeChecked();

        fireEvent.click(screen.getByRole('button', {name: /newConnection.dockerDetect/}));
        const list = await screen.findByRole('list', {name: 'newConnection.dockerDetectedLocal'});
        // No SSH login: the containers on this machine.
        expect(sshMocks.listDockerContainers.mock.calls[0][0]).toBeNull();
        fireEvent.click(within(list).getByRole('button'));
        fireEvent.click(screen.getByRole('radio', {name: 'newConnection.dockerRelayRun'}));

        // The relay replaces the host, so Load Databases works without one.
        fireEvent.click(screen.getByText('newConnection.loadDatabases'));
        await waitFor(() => {
            expect(listDatabasesParams).toBeDefined();
        });
        expect(listDatabasesParams).toMatchObject({
            docker_container: 'local-db',
            docker_relay: 'run',
        });
        expect(listDatabasesParams?.ssh_enabled).toBeFalsy();
    });

    it('warns when both a Docker container and a Compose service are set', async () => {
        renderModal(createInitialConnection({driver: 'mysql', ssh_enabled: true}));

        fireEvent.click(await screen.findByText('SSH'));
        fireEvent.click(await screen.findByRole('button', {name: /newConnection.docker$/}));
        fireEvent.change(await screen.findByPlaceholderText('myapp-postgres-1'), {
            target: {value: 'app-db-1'},
        });
        fireEvent.change(screen.getByPlaceholderText('postgres'), {
            target: {value: 'postgres'},
        });
        expect(screen.getByText('newConnection.dockerSelectorConflict')).toBeInTheDocument();

        fireEvent.change(screen.getByPlaceholderText('myapp-postgres-1'), {
            target: {value: ''},
        });
        expect(screen.queryByText('newConnection.dockerSelectorConflict')).not.toBeInTheDocument();
    });

    it("keeps an existing connection's stored keychain setting", async () => {
        renderModal(
            createInitialConnection({
                save_in_keychain: false,
                database: 'shop',
            }),
        );

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('get_connection_by_id', expect.anything());
        });
        expect(keychainCheckbox()).not.toBeChecked();
        expect(screen.getByText('newConnection.secretsStoredInPlainText')).toBeInTheDocument();
    });

    it('keeps an existing keychain-backed connection opted in', async () => {
        renderModal(
            createInitialConnection({
                save_in_keychain: true,
                database: 'shop',
            }),
        );

        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith('get_connection_by_id', expect.anything());
        });
        expect(keychainCheckbox()).toBeChecked();
        expect(
            screen.queryByText('newConnection.secretsStoredInPlainText'),
        ).not.toBeInTheDocument();
    });
});

describe('NewConnectionModal driver default username', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 8000;
        driverState.defaultUsername = 'root';
        vi.mocked(invoke).mockResolvedValue(undefined);
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    });

    function usernameInput() {
        return screen.getByPlaceholderText('newConnection.usernamePlaceholder');
    }

    function portInput() {
        return screen.getByPlaceholderText('3306');
    }

    it("pre-fills a new connection with the driver's default username and port", () => {
        renderModal();
        pickEngineFromCatalogue();

        expect(usernameInput()).toHaveValue('root');
        expect(portInput()).toHaveValue(8000);
    });

    it('leaves the username empty when the driver declares no default', () => {
        driverState.defaultUsername = undefined;
        renderModal();
        pickEngineFromCatalogue();

        expect(usernameInput()).toHaveValue('');
    });

    it('sends the default username, or the one the user typed instead', async () => {
        renderModal();
        pickEngineFromCatalogue();
        fireEvent.change(screen.getByPlaceholderText('newConnection.dbNamePlaceholder'), {
            target: {value: 'shop'},
        });

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'test_connection',
                expect.objectContaining({
                    request: expect.objectContaining({
                        params: expect.objectContaining({username: 'root', port: 8000}),
                    }),
                }),
            );
        });

        vi.mocked(invoke).mockClear();
        fireEvent.change(usernameInput(), {target: {value: 'admin'}});
        expect(usernameInput()).toHaveValue('admin');

        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() => {
            expect(invoke).toHaveBeenCalledWith(
                'test_connection',
                expect.objectContaining({
                    request: expect.objectContaining({
                        params: expect.objectContaining({username: 'admin'}),
                    }),
                }),
            );
        });
    });

    it.each(['admin', ''])(
        'keeps the saved username %j of an edited connection',
        async (username) => {
            renderModal(createInitialConnection({username, port: 8010}));

            await waitFor(() => {
                expect(invoke).toHaveBeenCalledWith('get_connection_by_id', expect.anything());
            });
            await waitFor(() => {
                expect(portInput()).toHaveValue(8010);
            });
            expect(usernameInput()).toHaveValue(username);
        },
    );
});

// Simulates a driver plugin (e.g. a cloud warehouse with a service-account
// key) storing a credential through `setSecretField` instead of `extra`.
interface SecretFieldContext {
    secretFields?: Record<string, {value: string; hasStoredValue: boolean; dirty: boolean}>;
    setSecretField?: (key: string, value: string) => void;
}

function PluginSecretField({context}: SlotComponentProps) {
    const c = context as SecretFieldContext;
    const state = c.secretFields?.credential;
    return (
        <div>
            <input
                aria-label="plugin-credential"
                value={state?.value ?? ''}
                placeholder={state?.hasStoredValue && !state.dirty ? 'stored-secret' : 'new-secret'}
                onChange={(event) => c.setSecretField?.('credential', event.target.value)}
            />
            <button type="button" onClick={() => c.setSecretField?.('credential', '')}>
                plugin-clear-credential
            </button>
            <span data-testid="plugin-secret-state">{JSON.stringify(state ?? null)}</span>
        </div>
    );
}

function renderModalWithSecretField(initialConnection?: InitialConnection) {
    const registry = registryWith({
        pluginId: 'warehouse',
        slot: 'connection-modal.extra_fields',
        component: PluginSecretField,
    });
    return render(
        <PluginSlotContext.Provider value={registry}>
            <NewConnectionModal
                isOpen={true}
                onClose={vi.fn()}
                onSave={vi.fn()}
                initialConnection={initialConnection}
            />
        </PluginSlotContext.Provider>,
    );
}

function invokeArgs(command: string): Record<string, unknown> | undefined {
    const call = vi.mocked(invoke).mock.calls.find(([name]) => name === command);
    return call?.[1] as Record<string, unknown> | undefined;
}

describe('NewConnectionModal extra_fields slot plugin secrets', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'list_databases' ? [] : 'ok',
        );
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    });

    function connectionWithStoredSecret(): InitialConnection {
        const connection = createInitialConnection({driver: 'mysql'});
        connection.plugin_secret_keys = ['credential'];
        return connection;
    }

    it.each([
        ['file-vault', 'newConnection.filePathPlaceholder'],
        ['folder-vault', 'newConnection.folderPathPlaceholder'],
    ])('tests and saves a secret alongside the path for %s', async (driver, placeholder) => {
        const connection = createInitialConnection({driver, database: '/tmp/vault'});
        connection.plugin_secret_keys = ['credential'];
        const registry = registryWith({
            pluginId: driver,
            slot: 'connection-modal.extra_fields',
            component: PluginSecretField,
        });
        render(
            <PluginSlotContext.Provider value={registry}>
                <NewConnectionModal
                    isOpen={true}
                    onClose={vi.fn()}
                    onSave={vi.fn()}
                    initialConnection={connection}
                />
            </PluginSlotContext.Provider>,
        );

        expect(await screen.findByPlaceholderText(placeholder)).toHaveValue('/tmp/vault');
        const input = screen.getByLabelText('plugin-credential');
        expect(input).toHaveAttribute('placeholder', 'stored-secret');
        expect(input).toHaveValue('');
        fireEvent.change(input, {target: {value: 'replacement'}});
        fireEvent.click(screen.getByText('newConnection.testConnection'));

        await waitFor(() => {
            expect(invokeArgs('test_connection')?.request).toMatchObject({
                params: {driver, database: '/tmp/vault'},
                plugin_secret_changes: {credential: 'replacement'},
            });
        });
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() => {
            expect(invokeArgs('update_connection')?.pluginSecretChanges).toEqual({
                credential: 'replacement',
            });
        });
        expect(JSON.stringify(updateConnectionPayload())).not.toContain('replacement');
    });

    it('keeps other plugins out of the selected file driver’s secret fields', async () => {
        renderModalWithSecretField(
            createInitialConnection({driver: 'file-vault', database: '/tmp/vault'}),
        );
        expect(
            await screen.findByPlaceholderText('newConnection.filePathPlaceholder'),
        ).toBeVisible();
        expect(screen.queryByLabelText('plugin-credential')).toBeNull();
    });

    it('exposes a stored secret only as metadata', async () => {
        renderModalWithSecretField(connectionWithStoredSecret());

        const input = await screen.findByLabelText('plugin-credential');
        expect(input).toHaveValue('');
        expect(input).toHaveAttribute('placeholder', 'stored-secret');
        expect(screen.getByTestId('plugin-secret-state')).toHaveTextContent(
            '{"value":"","hasStoredValue":true,"dirty":false}',
        );
    });

    it('sends a replaced secret to Test Connection as a pending change', async () => {
        renderModalWithSecretField(connectionWithStoredSecret());

        fireEvent.change(await screen.findByLabelText('plugin-credential'), {
            target: {value: 'replacement'},
        });
        fireEvent.click(screen.getByText('newConnection.testConnection'));

        await waitFor(() => {
            expect(invokeArgs('test_connection')).toBeDefined();
        });
        const request = invokeArgs('test_connection')?.request as Record<string, unknown>;
        expect(request.plugin_secret_changes).toEqual({credential: 'replacement'});
        expect(
            (request.params as {extra?: Record<string, string>}).extra?.credential,
        ).toBeUndefined();
    });

    it('clears a stored secret with an explicit null on save', async () => {
        renderModalWithSecretField(connectionWithStoredSecret());

        fireEvent.click(await screen.findByText('plugin-clear-credential'));
        expect(screen.getByTestId('plugin-secret-state')).toHaveTextContent(
            '{"value":"","hasStoredValue":true,"dirty":true}',
        );
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invokeArgs('update_connection')).toBeDefined();
        });
        expect(invokeArgs('update_connection')?.pluginSecretChanges).toEqual({
            credential: null,
        });
    });

    it('sends no secret changes when the plugin leaves the field untouched', async () => {
        renderModalWithSecretField(connectionWithStoredSecret());

        await screen.findByLabelText('plugin-credential');
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() => {
            expect(invokeArgs('update_connection')).toBeDefined();
        });
        expect(invokeArgs('update_connection')?.pluginSecretChanges).toEqual({});
    });
});

describe('NewConnectionModal credential profiles', () => {
    const profiles = [
        {id: 'profile-1', name: 'Shared login', username: 'profile_user'},
        {id: 'profile-2', name: 'Other login', username: 'other_user'},
    ];

    function profileSelect() {
        return screen.getByRole('combobox', {name: 'newConnection.selectCredentialProfile'});
    }

    async function fillNewMysqlConnection() {
        renderModal();
        pickEngineFromCatalogue();
        fireEvent.change(screen.getByPlaceholderText('newConnection.namePlaceholder'), {
            target: {value: 'Profile DB'},
        });
        fireEvent.change(screen.getByPlaceholderText('localhost'), {
            target: {value: 'localhost'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.dbNamePlaceholder'), {
            target: {value: 'app'},
        });
        await waitFor(() => expect(profileSelect()).toBeInTheDocument());
    }

    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 3306;
        credentialProfileMocks.loadCredentialProfiles.mockResolvedValue(profiles);
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
        vi.mocked(invoke).mockImplementation(async (command) => {
            if (command === 'save_connection') {
                return {id: 'new-connection', params: {save_in_keychain: true}};
            }
            if (command === 'update_connection') {
                return {id: 'connection-1', params: {save_in_keychain: true}};
            }
            if (command === 'get_connection_by_id') {
                return {
                    id: 'connection-1',
                    name: 'Existing',
                    params: {
                        driver: 'mysql',
                        database: 'app',
                        host: 'localhost',
                        username: 'profile_user',
                        credential_profile_id: 'profile-1',
                        save_in_keychain: true,
                    },
                };
            }
            return 'ok';
        });
    });

    it('renders credential fields while profiles load and updates the picker when they arrive', async () => {
        let resolveProfiles!: (value: typeof profiles) => void;
        const pendingProfiles = new Promise<typeof profiles>((resolve) => {
            resolveProfiles = resolve;
        });
        credentialProfileMocks.loadCredentialProfiles.mockReturnValue(pendingProfiles);

        renderModal();
        pickEngineFromCatalogue();
        fireEvent.change(screen.getByPlaceholderText('newConnection.namePlaceholder'), {
            target: {value: 'Profile DB'},
        });
        fireEvent.change(screen.getByPlaceholderText('localhost'), {
            target: {value: 'localhost'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.dbNamePlaceholder'), {
            target: {value: 'app'},
        });
        await waitFor(() => expect(profileSelect()).toBeInTheDocument());

        resolveProfiles(profiles);
        await waitFor(() =>
            expect(profileSelect().querySelectorAll('option').length).toBeGreaterThan(1),
        );
        fireEvent.change(profileSelect(), {target: {value: 'profile-1'}});
        expect(screen.getByPlaceholderText('newConnection.usernamePlaceholder')).toHaveValue(
            'profile_user',
        );
    });

    it('saves a new connection with a selected credential profile and no inline password', async () => {
        await fillNewMysqlConnection();
        fireEvent.change(profileSelect(), {target: {value: 'profile-1'}});
        expect(screen.getByPlaceholderText('newConnection.usernamePlaceholder')).toHaveValue(
            'profile_user',
        );
        expect(
            screen.queryByPlaceholderText('newConnection.passwordPlaceholder'),
        ).not.toBeInTheDocument();
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('save_connection', expect.anything()),
        );
        const payload = invokeArgs('save_connection');
        expect(payload?.params).toMatchObject({
            credential_profile_id: 'profile-1',
            username: 'profile_user',
        });
        expect(payload?.params).not.toHaveProperty('password');
    });

    it('reopens an existing profile-linked connection without showing a password field', async () => {
        renderModal(
            createInitialConnection({
                host: 'localhost',
                username: 'profile_user',
                credential_profile_id: 'profile-1',
                save_in_keychain: true,
            }),
        );
        await waitFor(() => expect(profileSelect()).toHaveValue('profile-1'));
        expect(
            screen.queryByPlaceholderText('newConnection.passwordPlaceholder'),
        ).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('••••••••')).not.toBeInTheDocument();
    });

    it('switches between profiles and updates the username', async () => {
        await fillNewMysqlConnection();
        fireEvent.change(profileSelect(), {target: {value: 'profile-1'}});
        expect(screen.getByPlaceholderText('newConnection.usernamePlaceholder')).toHaveValue(
            'profile_user',
        );
        fireEvent.change(profileSelect(), {target: {value: 'profile-2'}});
        expect(screen.getByPlaceholderText('newConnection.usernamePlaceholder')).toHaveValue(
            'other_user',
        );
    });

    it('unlinks a profile and restores inline credential fields on save', async () => {
        renderModal(
            createInitialConnection({
                host: 'localhost',
                username: 'profile_user',
                credential_profile_id: 'profile-1',
                save_in_keychain: true,
            }),
        );
        await waitFor(() => expect(profileSelect()).toHaveValue('profile-1'));
        fireEvent.change(profileSelect(), {target: {value: ''}});
        const passwordInput = screen.getByPlaceholderText('••••••••');
        expect(passwordInput).toBeInTheDocument();
        fireEvent.change(passwordInput, {
            target: {value: 'inline-secret'},
        });
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('update_connection', expect.anything()),
        );
        const payload = updateConnectionPayload();
        expect(payload).toMatchObject({password: 'inline-secret'});
        expect(payload).not.toHaveProperty('credential_profile_id');
    });

    it('sends the IAM token on Test Connection when a profile is selected', async () => {
        await fillNewMysqlConnection();
        fireEvent.change(profileSelect(), {target: {value: 'profile-1'}});
        await waitFor(() => expect(profileSelect()).toHaveValue('profile-1'));

        fireEvent.click(screen.getByText('SSL'));
        const iam = screen.getByRole('checkbox', {name: /newConnection\.useIamAuth/});
        fireEvent.click(iam);
        expect(iam).toBeChecked();

        fireEvent.click(screen.getByText('newConnection.general'));
        fireEvent.change(screen.getByPlaceholderText('newConnection.passwordPlaceholder'), {
            target: {value: 'rds-token'},
        });
        fireEvent.click(screen.getByText('newConnection.testConnection'));

        await waitFor(() => {
            expect(invokeArgs('test_connection')).toBeDefined();
        });
        const request = invokeArgs('test_connection')?.request as {
            params: Record<string, unknown>;
        };
        expect(request.params).toMatchObject({
            credential_profile_id: 'profile-1',
            use_iam_auth: true,
            password: 'rds-token',
            username: 'profile_user',
        });
    });

    it('creates a profile from inline credentials and links the connection on save', async () => {
        credentialProfileMocks.createCredentialProfile.mockResolvedValue({
            id: 'profile-new',
            name: 'From connection',
            username: 'inline_user',
        });
        await fillNewMysqlConnection();
        fireEvent.change(screen.getByPlaceholderText('newConnection.usernamePlaceholder'), {
            target: {value: 'inline_user'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.passwordPlaceholder'), {
            target: {value: 'inline-secret'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfile'));
        fireEvent.change(screen.getByPlaceholderText('credentialProfiles.namePlaceholder'), {
            target: {value: 'From connection'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfileConfirm'));
        expect(credentialProfileMocks.createCredentialProfile).not.toHaveBeenCalled();
        expect(profileSelect()).toHaveValue('');
        expect(
            screen.getByText('newConnection.saveAsCredentialProfilePending'),
        ).toBeInTheDocument();
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(credentialProfileMocks.createCredentialProfile).toHaveBeenCalledWith(
                'From connection',
                'inline_user',
                'inline-secret',
                expect.anything(),
            ),
        );
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('save_connection', expect.anything()),
        );
        const payload = invokeArgs('save_connection');
        expect(payload?.params).toMatchObject({
            credential_profile_id: 'profile-new',
            username: 'inline_user',
        });
        expect(payload?.params).not.toHaveProperty('password');
    });

    it('cancels save-as-profile without creating a profile or changing the selection', async () => {
        await fillNewMysqlConnection();
        fireEvent.change(screen.getByPlaceholderText('newConnection.usernamePlaceholder'), {
            target: {value: 'inline_user'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.passwordPlaceholder'), {
            target: {value: 'inline-secret'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfile'));
        fireEvent.click(
            screen.getByRole('button', {name: 'newConnection.saveAsCredentialProfileCancel'}),
        );
        expect(credentialProfileMocks.createCredentialProfile).not.toHaveBeenCalled();
        expect(profileSelect()).toHaveValue('');
    });

    it('does not create a profile when save-as is confirmed but the connection modal is closed', async () => {
        await fillNewMysqlConnection();
        fireEvent.change(screen.getByPlaceholderText('newConnection.usernamePlaceholder'), {
            target: {value: 'inline_user'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.passwordPlaceholder'), {
            target: {value: 'inline-secret'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfile'));
        fireEvent.change(screen.getByPlaceholderText('credentialProfiles.namePlaceholder'), {
            target: {value: 'Orphan test'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfileConfirm'));
        fireEvent.click(screen.getByRole('button', {name: 'modal-close'}));
        expect(credentialProfileMocks.createCredentialProfile).not.toHaveBeenCalled();
    });

    it('rolls back a created profile when connection save fails before persistence commits', async () => {
        credentialProfileMocks.createCredentialProfile.mockResolvedValue({
            id: 'profile-new',
            name: 'From connection',
            username: 'inline_user',
        });
        credentialProfileMocks.deleteCredentialProfile.mockResolvedValue(undefined);
        vi.mocked(invoke).mockImplementation(async (command: string) => {
            if (command === 'save_connection') {
                throw new Error("Credential profile 'profile-new' not found");
            }
            return 'ok';
        });

        await fillNewMysqlConnection();
        fireEvent.change(screen.getByPlaceholderText('newConnection.usernamePlaceholder'), {
            target: {value: 'inline_user'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.passwordPlaceholder'), {
            target: {value: 'inline-secret'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfile'));
        fireEvent.change(screen.getByPlaceholderText('credentialProfiles.namePlaceholder'), {
            target: {value: 'From connection'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfileConfirm'));
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() =>
            expect(credentialProfileMocks.createCredentialProfile).toHaveBeenCalledTimes(1),
        );
        await waitFor(() =>
            expect(credentialProfileMocks.deleteCredentialProfile).toHaveBeenCalledWith(
                'profile-new',
                expect.anything(),
            ),
        );
        expect(invoke).toHaveBeenCalledWith('save_connection', expect.anything());
    });

    it('keeps a save-as profile when the save RPC rejects after server-side persistence', async () => {
        credentialProfileMocks.createCredentialProfile.mockResolvedValue({
            id: 'profile-new',
            name: 'From connection',
            username: 'inline_user',
        });
        credentialProfileMocks.deleteCredentialProfile.mockResolvedValue(undefined);
        vi.mocked(invoke).mockImplementation(async (command: string) => {
            if (command === 'save_connection') {
                throw new Error('save failed');
            }
            return 'ok';
        });

        await fillNewMysqlConnection();
        fireEvent.change(screen.getByPlaceholderText('newConnection.usernamePlaceholder'), {
            target: {value: 'inline_user'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.passwordPlaceholder'), {
            target: {value: 'inline-secret'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfile'));
        fireEvent.change(screen.getByPlaceholderText('credentialProfiles.namePlaceholder'), {
            target: {value: 'From connection'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfileConfirm'));
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() =>
            expect(credentialProfileMocks.createCredentialProfile).toHaveBeenCalledTimes(1),
        );
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('save_connection', expect.anything()),
        );
        expect(credentialProfileMocks.deleteCredentialProfile).not.toHaveBeenCalled();
    });

    it('keeps a save-as profile when connection save succeeds but tags persistence fails', async () => {
        credentialProfileMocks.createCredentialProfile.mockResolvedValue({
            id: 'profile-new',
            name: 'From connection',
            username: 'inline_user',
        });
        credentialProfileMocks.deleteCredentialProfile.mockResolvedValue(undefined);
        vi.mocked(invoke).mockImplementation(async (command: string) => {
            if (command === 'save_connection') {
                return {id: 'new-connection', params: {save_in_keychain: true}};
            }
            if (command === 'set_connection_tags') {
                throw new Error('tags failed');
            }
            return 'ok';
        });

        await fillNewMysqlConnection();
        fireEvent.change(screen.getByPlaceholderText('newConnection.usernamePlaceholder'), {
            target: {value: 'inline_user'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.passwordPlaceholder'), {
            target: {value: 'inline-secret'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfile'));
        fireEvent.change(screen.getByPlaceholderText('credentialProfiles.namePlaceholder'), {
            target: {value: 'From connection'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfileConfirm'));
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() =>
            expect(credentialProfileMocks.createCredentialProfile).toHaveBeenCalledTimes(1),
        );
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('save_connection', expect.anything()),
        );
        expect(credentialProfileMocks.deleteCredentialProfile).not.toHaveBeenCalled();
    });

    it('does not delete a save-as profile when connection save returns an ambiguous response', async () => {
        credentialProfileMocks.createCredentialProfile.mockResolvedValue({
            id: 'profile-new',
            name: 'From connection',
            username: 'inline_user',
        });
        credentialProfileMocks.deleteCredentialProfile.mockResolvedValue(undefined);
        vi.mocked(invoke).mockImplementation(async (command: string) => {
            if (command === 'save_connection') {
                return {params: {save_in_keychain: true}};
            }
            return 'ok';
        });

        await fillNewMysqlConnection();
        fireEvent.change(screen.getByPlaceholderText('newConnection.usernamePlaceholder'), {
            target: {value: 'inline_user'},
        });
        fireEvent.change(screen.getByPlaceholderText('newConnection.passwordPlaceholder'), {
            target: {value: 'inline-secret'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfile'));
        fireEvent.change(screen.getByPlaceholderText('credentialProfiles.namePlaceholder'), {
            target: {value: 'From connection'},
        });
        fireEvent.click(screen.getByText('newConnection.saveAsCredentialProfileConfirm'));
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() =>
            expect(credentialProfileMocks.createCredentialProfile).toHaveBeenCalledTimes(1),
        );
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('save_connection', expect.anything()),
        );
        expect(credentialProfileMocks.deleteCredentialProfile).not.toHaveBeenCalled();
    });
});

describe('NewConnectionModal plugin-owned setup', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.catalogueDriver = 'cloud-provider';
        driverState.setupDeclared = true;
        vi.mocked(invoke).mockImplementation(async (command) =>
            ['list_databases', 'list_connection_tags'].includes(String(command)) ? [] : 'ok',
        );
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    });

    afterEach(() => {
        driverState.catalogueDriver = 'mysql';
    });

    function renderSetup(pluginId = 'cloud-provider', initialConnection?: InitialConnection) {
        const onSave = vi.fn();
        const onClose = vi.fn();
        const contexts: SlotComponentProps['context'][] = [];
        const registry = registryWith({
            pluginId,
            slot: 'connection-modal.setup',
            component: ({context}) => {
                contexts.push(context);
                return (
                    <>
                        <span>Provider login</span>
                        <button
                            onClick={() => {
                                void (context.onConnectionCreated as () => void)();
                            }}
                        >
                            Import provider
                        </button>
                        <button onClick={context.onClose as () => void}>Done provider</button>
                    </>
                );
            },
        });
        render(
            <PluginSlotContext.Provider value={registry}>
                <NewConnectionModal
                    isOpen
                    onClose={onClose}
                    onSave={onSave}
                    initialConnection={initialConnection}
                />
            </PluginSlotContext.Provider>,
        );
        return {onSave, onClose, contexts};
    }

    it('mounts an optional driver action inside the standard creation wizard and closes after import', async () => {
        driverState.setupDeclared = false;
        const onSave = vi.fn();
        const onClose = vi.fn();
        const registry = registryWith({
            pluginId: 'cloud-provider',
            slot: 'connection-modal.actions',
            component: ({context}) => (
                <button onClick={() => void (context.onConnectionCreated as () => void)()}>
                    Import {String(context.connectionName)}
                </button>
            ),
        });
        const {unmount} = render(
            <PluginSlotContext.Provider value={registry}>
                <NewConnectionModal isOpen onClose={onClose} onSave={onSave} />
            </PluginSlotContext.Provider>,
        );
        expect(screen.queryByRole('button', {name: /^Import /})).not.toBeInTheDocument();
        pickEngineFromCatalogue();
        const input = await screen.findByPlaceholderText('newConnection.namePlaceholder');
        fireEvent.change(input, {target: {value: 'Analytics'}});
        expect(
            screen.getByRole('button', {name: 'newConnection.testConnection'}),
        ).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: /appearance/i}));
        fireEvent.click(screen.getByRole('tab', {name: /image/i}));
        fireEvent.click(screen.getByRole('button', {name: 'choose image'}));
        fireEvent.click(await screen.findByRole('button', {name: 'remove image'}));
        fireEvent.click(screen.getByRole('button', {name: 'newConnection.general'}));
        fireEvent.click(screen.getByRole('button', {name: 'Import Analytics'}));
        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        unmount();
        expect(invoke).toHaveBeenCalledWith('delete_connection_icon', {
            relativePath: 'connection-icons/draft.png',
        });
        expect(onSave).toHaveBeenCalledOnce();
        expect(vi.mocked(invoke).mock.calls.some(([cmd]) => cmd === 'save_connection')).toBe(false);
    });

    it('replaces the new connection form and actions with owner setup and refreshes before closing', async () => {
        const {onSave, onClose, contexts} = renderSetup();
        pickEngineFromCatalogue();
        expect(await screen.findByText('Provider login')).toBeInTheDocument();
        expect(contexts.at(-1)).toEqual({
            driver: 'cloud-provider',
            connectionId: null,
            isEditing: false,
            onConnectionCreated: expect.any(Function),
            onClose: expect.any(Function),
        });
        expect(
            screen.queryByPlaceholderText('newConnection.namePlaceholder'),
        ).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'environment.label'})).not.toBeInTheDocument();
        expect(screen.queryByPlaceholderText('localhost')).not.toBeInTheDocument();
        expect(screen.queryByText('newConnection.connectionString')).not.toBeInTheDocument();
        expect(screen.queryByText('newConnection.connectVia')).not.toBeInTheDocument();
        expect(
            screen.queryByRole('button', {name: 'newConnection.general'}),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole('button', {name: 'newConnection.testConnection'}),
        ).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'newConnection.save'})).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'Import provider'}));
        expect(onSave).toHaveBeenCalledOnce();
        expect(onClose).not.toHaveBeenCalled();
        expect(
            vi
                .mocked(invoke)
                .mock.calls.some(([c]) => c === 'save_connection' || c === 'test_connection'),
        ).toBe(false);
        fireEvent.click(screen.getByRole('button', {name: 'Done provider'}));
        expect(onClose).toHaveBeenCalledOnce();
        fireEvent.click(screen.getByRole('button', {name: 'newConnection.changeDatabase'}));
        expect(
            screen.getByRole('button', {name: 'connectionCatalogue.connectTo'}),
        ).toBeInTheDocument();
    });
    it('preserves implicit activation and does not reload unrelated plugin UI when selecting an installed provider', async () => {
        renderSetup();
        pickEngineFromCatalogue();
        await screen.findByText('Provider login');
        expect(
            settingsState.update.mock.calls.filter(([name]) => name === 'activeExternalDrivers'),
        ).toHaveLength(0);
    });
    it('only activates a deliberately disabled provider without dropping other enabled plugins', async () => {
        settingsState.activeExternalDrivers = ['legacy-ui'];
        renderSetup();
        pickEngineFromCatalogue();
        await screen.findByText('Provider login');
        expect(settingsState.update).toHaveBeenCalledWith('activeExternalDrivers', [
            'legacy-ui',
            'cloud-provider',
        ]);
    });

    it('fails closed when the manifest declares setup but the UI is missing', async () => {
        renderModal();
        pickEngineFromCatalogue();
        expect(await screen.findByText('pluginWorkspace.unavailable')).toBeInTheDocument();
        expect(screen.queryByPlaceholderText('localhost')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'newConnection.save'})).not.toBeInTheDocument();
    });

    it('keeps the normal form when a contribution has no setup manifest declaration', async () => {
        driverState.setupDeclared = false;
        renderSetup();
        pickEngineFromCatalogue();
        expect(await screen.findByPlaceholderText('localhost')).toBeInTheDocument();
        expect(screen.queryByText('Provider login')).not.toBeInTheDocument();
        expect(
            screen.getByRole('button', {name: 'newConnection.testConnection'}),
        ).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'newConnection.save'})).toBeInTheDocument();
    });

    it('does not render another plugin in the selected provider setup', async () => {
        renderSetup('another-plugin');
        pickEngineFromCatalogue();
        expect(await screen.findByText('pluginWorkspace.unavailable')).toBeInTheDocument();
        expect(screen.queryByText('Provider login')).not.toBeInTheDocument();
    });

    it('keeps editing metadata and credentials while hiding SQL and network fields', async () => {
        const initial = createInitialConnection({
            driver: 'cloud-provider',
            database: '',
            host: 'bound.example',
            username: 'owner',
            save_in_keychain: true,
            extra: {project_id: 'project-1'},
        });
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'get_connection_by_id'
                ? {...initial, params: {...initial.params, password: 'loaded-secret'}}
                : ['list_databases', 'list_connection_tags'].includes(String(command))
                  ? []
                  : 'ok',
        );
        const {contexts, onSave} = renderSetup('cloud-provider', initial);
        expect(await screen.findByText('Provider login')).toBeInTheDocument();
        expect(contexts.at(-1)).toMatchObject({connectionId: initial.id, isEditing: true});
        const name = screen.getByPlaceholderText('newConnection.namePlaceholder');
        await waitFor(() => expect(name).toHaveValue(initial.name));
        fireEvent.change(name, {target: {value: 'Renamed provider'}});
        expect(screen.queryByPlaceholderText('localhost')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'SSL'})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'SSH'})).not.toBeInTheDocument();
        expect(screen.queryByText('newConnection.connectVia')).not.toBeInTheDocument();
        expect(
            screen.queryByRole('button', {name: 'newConnection.testConnection'}),
        ).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'newConnection.advanced'}));
        expect(screen.queryByText('newConnection.connectTimeout')).not.toBeInTheDocument();
        fireEvent.change(screen.getByRole('combobox', {name: 'newConnection.mcpApprovalMode'}), {
            target: {value: 'off'},
        });
        fireEvent.click(screen.getByRole('button', {name: 'newConnection.appearance'}));
        expect(screen.getByRole('button', {name: 'settings.privacy'})).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'newConnection.save'}));
        await waitFor(() => expect(onSave).toHaveBeenCalledOnce());
        expect(updateConnectionPayload()).toMatchObject({
            ...initial.params,
            mcp_approval_mode: 'off',
        });
        expect(updateConnectionPayload()).not.toHaveProperty('password');
        expect(vi.mocked(invoke).mock.calls.some(([c]) => c === 'save_connection')).toBe(false);
    });
});

describe('NewConnectionModal MCP approval', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 15432;
        driverState.multiDatabase = false;
        vi.mocked(invoke).mockResolvedValue('ok');
        sshMocks.loadSshConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
    });

    it('omits host policy from the editor and update for a database-only session', async () => {
        localAdmin.mockReturnValue(false);
        try {
            renderModal(createInitialConnection({host: 'localhost', mcp_approval_mode: 'off'}));
            fireEvent.click(await screen.findByText('newConnection.advanced'));
            expect(
                screen.queryByRole('combobox', {name: 'newConnection.mcpApprovalMode'}),
            ).toBeNull();
            fireEvent.click(screen.getByText('newConnection.save'));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith('update_connection', expect.anything()),
            );
            expect(updateConnectionPayload()).not.toHaveProperty('mcp_approval_mode');
        } finally {
            localAdmin.mockReturnValue(true);
        }
    });

    it.each([
        [undefined, 'all', 'all'],
        ['off', '', null],
        ['writes_only', 'writes_only', 'writes_only'],
    ] as const)(
        'passes the chosen override when the saved value is %s',
        async (before, after, saved) => {
            renderModal(createInitialConnection({host: 'localhost', mcp_approval_mode: before}));
            fireEvent.click(await screen.findByText('newConnection.advanced'));
            const picker = screen.getByRole('combobox', {name: 'newConnection.mcpApprovalMode'});
            expect(picker).toHaveValue(before ?? '');
            expect(
                screen.getByRole('option', {name: 'newConnection.mcpApprovalInherit'}),
            ).toHaveValue('');
            if (after !== before) {
                fireEvent.change(picker, {target: {value: after}});
            }
            fireEvent.click(screen.getByText('newConnection.save'));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith(
                    'update_connection',
                    expect.objectContaining({
                        params: expect.objectContaining({mcp_approval_mode: saved}),
                    }),
                ),
            );
        },
    );
});

describe('NewConnectionModal connect timeout', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 15432;
        driverState.multiDatabase = false;
        vi.mocked(invoke).mockResolvedValue('ok');
        sshMocks.loadSshConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
    });

    function connectTimeoutInput() {
        const label = screen.getByText('newConnection.connectTimeout');
        return label.parentElement!.querySelector('input')!;
    }

    it('saves the timeout set on the Advanced tab', async () => {
        renderModal(createInitialConnection({host: 'localhost'}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        fireEvent.change(connectTimeoutInput(), {target: {value: '15'}});
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({connect_timeout_secs: 15}),
                }),
            ),
        );
    });

    it('caps a timeout above one hour before saving', async () => {
        renderModal(createInitialConnection({host: 'localhost'}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        fireEvent.change(connectTimeoutInput(), {target: {value: '99999999999'}});
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({connect_timeout_secs: 3600}),
                }),
            ),
        );
    });

    it('drops the timeout when the field is cleared', async () => {
        renderModal(createInitialConnection({host: 'localhost', connect_timeout_secs: 15}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        expect(connectTimeoutInput()).toHaveValue(15);
        fireEvent.change(connectTimeoutInput(), {target: {value: ''}});
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.not.objectContaining({connect_timeout_secs: expect.anything()}),
                }),
            ),
        );
    });

    it('is offered for a plugin that declares a supported SQL dialect', async () => {
        renderModal(createInitialConnection({driver: 'postgresql', host: 'localhost'}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        fireEvent.change(connectTimeoutInput(), {target: {value: '20'}});
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        driver: 'postgresql',
                        connect_timeout_secs: 20,
                    }),
                }),
            ),
        );
    });

    it('is not offered for drivers that do not read it', async () => {
        renderModal(createInitialConnection({driver: 'sqlite', database: '/tmp/a.db'}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        expect(screen.queryByText('newConnection.connectTimeout')).not.toBeInTheDocument();
    });
});

describe('NewConnectionModal database input of a flat multi-database plugin', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 15432;
        driverState.multiDatabase = false;
        vi.mocked(invoke).mockImplementation(async (command) =>
            command === 'list_databases' ? ['app/logs', 'app/main'] : 'ok',
        );
        sshMocks.loadSshConnections.mockResolvedValue([]);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
    });

    function surrealConnection(params: Partial<InitialConnectionParams> = {}) {
        return createInitialConnection({
            driver: 'surrealdb',
            host: 'localhost',
            port: 8000,
            database: '',
            ...params,
        });
    }

    async function openDatabasesTab() {
        fireEvent.click(await screen.findByText('newConnection.selectDatabases'));
    }

    function databaseInput() {
        return screen.getByRole('textbox', {name: 'Namespace/Database'});
    }

    function typeDatabase(value: string) {
        fireEvent.change(databaseInput(), {target: {value}});
    }

    function sentParams(params: Record<string, unknown>) {
        return expect.objectContaining({
            request: expect.objectContaining({params: expect.objectContaining(params)}),
        });
    }

    it('shows the input with the manifest label and placeholder on the Databases tab', async () => {
        renderModal(surrealConnection());
        await openDatabasesTab();

        expect(databaseInput()).toHaveAttribute('placeholder', 'namespace/database');
        expect(databaseInput()).toHaveAccessibleDescription(
            'newConnection.databasesTabDatabaseHint',
        );
        // It stays above the mode switch, so it applies to both modes.
        fireEvent.click(screen.getByText('newConnection.chooseDatabases'));
        expect(databaseInput()).toBeInTheDocument();
    });

    it('is not shown for a built-in driver or a plugin that does not declare it', async () => {
        driverState.multiDatabase = true;
        const {unmount} = renderModal(createInitialConnection({host: 'localhost', database: ''}));
        await openDatabasesTab();
        expect(screen.queryByText('newConnection.databasesTabDatabaseHint')).toBeNull();
        expect(screen.queryByPlaceholderText('newConnection.dbNamePlaceholder')).toBeNull();
        unmount();

        renderModal(createInitialConnection({driver: 'redis', host: 'localhost', database: ''}));
        await openDatabasesTab();
        expect(screen.queryByText('newConnection.databasesTabDatabaseHint')).toBeNull();
        expect(screen.queryByPlaceholderText('newConnection.dbNamePlaceholder')).toBeNull();
    });

    it('sends the value with Load Databases', async () => {
        renderModal(surrealConnection());
        await openDatabasesTab();
        typeDatabase('app');
        fireEvent.click(screen.getByText('newConnection.chooseDatabases'));
        fireEvent.click(screen.getByText('newConnection.loadDatabases'));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'list_databases',
                expect.objectContaining({
                    request: expect.objectContaining({
                        params: expect.objectContaining({driver: 'surrealdb', database: 'app'}),
                    }),
                }),
            ),
        );
        expect(await screen.findByRole('button', {name: 'app/main'})).toBeInTheDocument();
    });

    it('sends the value with Test Connection in All databases mode', async () => {
        renderModal(surrealConnection());
        await openDatabasesTab();
        typeDatabase(' app/main ');
        fireEvent.click(screen.getByText('newConnection.testConnection'));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'test_connection',
                sentParams({database: 'app/main'}),
            ),
        );
    });

    it('sends the value with Test Connection before a database is chosen', async () => {
        renderModal(surrealConnection());
        await openDatabasesTab();
        typeDatabase('app/main');
        fireEvent.click(screen.getByText('newConnection.chooseDatabases'));
        fireEvent.click(screen.getByText('newConnection.testConnection'));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'test_connection',
                sentParams({database: 'app/main'}),
            ),
        );
    });

    it('saves the value in All databases mode, which still saves no selection', async () => {
        renderModal(surrealConnection());
        await openDatabasesTab();
        typeDatabase(' app/main ');
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        database: '',
                        default_database: 'app/main',
                    }),
                }),
            ),
        );
    });

    it('saves the value next to the chosen databases', async () => {
        renderModal(surrealConnection());
        await openDatabasesTab();
        typeDatabase('app');
        fireEvent.click(screen.getByText('newConnection.chooseDatabases'));
        fireEvent.click(screen.getByText('newConnection.loadDatabases'));
        fireEvent.click(await screen.findByRole('button', {name: 'app/logs'}));
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({
                        database: 'app/logs',
                        default_database: 'app',
                    }),
                }),
            ),
        );
    });

    it('drops a cleared value on save', async () => {
        renderModal(surrealConnection({default_database: 'app/main'}));
        await openDatabasesTab();
        typeDatabase('');
        fireEvent.click(screen.getByText('newConnection.save'));

        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.not.objectContaining({default_database: expect.anything()}),
                }),
            ),
        );
    });

    it('shows the saved value when editing a connection in All databases mode', async () => {
        renderModal(surrealConnection({default_database: 'app/main'}));
        await openDatabasesTab();

        expect(databaseInput()).toHaveValue('app/main');
        expect(screen.getByText('newConnection.allDatabasesHint')).toBeInTheDocument();
    });

    it('shows the saved value, not the first chosen database, when editing a selection', async () => {
        renderModal(
            surrealConnection({database: ['app/main', 'app/logs'], default_database: 'app'}),
        );
        await openDatabasesTab();

        expect(databaseInput()).toHaveValue('app');
        expect(
            await screen.findByRole('combobox', {name: 'newConnection.defaultDatabase'}),
        ).toHaveValue('app/main');
    });

    it('does not take a saved selection as the default when none was saved', async () => {
        for (const database of [['app/main', 'app/logs'], 'app/main']) {
            vi.mocked(invoke).mockClear();
            const {unmount} = renderModal(surrealConnection({database}));
            await openDatabasesTab();

            expect(databaseInput()).toHaveValue('');
            fireEvent.click(screen.getByText('newConnection.save'));
            await waitFor(() =>
                expect(invoke).toHaveBeenCalledWith('update_connection', expect.anything()),
            );
            expect(
                vi
                    .mocked(invoke)
                    .mock.calls.find(([command]) => command === 'update_connection')?.[1],
            ).toEqual(
                expect.objectContaining({
                    params: expect.not.objectContaining({default_database: expect.anything()}),
                }),
            );
            unmount();
        }
    });

    it('is filled by an imported connection string', async () => {
        renderModal(surrealConnection());
        fireEvent.change(
            await screen.findByPlaceholderText('newConnection.connectionStringPlaceholder'),
            {target: {value: 'surrealdb://reader:secret@db.example:8000/app/main'}},
        );
        await openDatabasesTab();

        expect(databaseInput()).toHaveValue('app/main');
    });

    it('keeps sending and saving no database in All databases mode for other drivers', async () => {
        driverState.multiDatabase = true;
        renderModal(
            createInitialConnection({host: 'localhost', database: '', default_database: 'stale'}),
        );
        await openDatabasesTab();
        fireEvent.click(screen.getByText('newConnection.testConnection'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith('test_connection', sentParams({database: ''})),
        );

        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({database: ''}),
                }),
            ),
        );
        expect(
            vi.mocked(invoke).mock.calls.find(([command]) => command === 'update_connection')?.[1],
        ).toEqual(
            expect.objectContaining({
                params: expect.not.objectContaining({default_database: expect.anything()}),
            }),
        );
    });
});

describe('NewConnectionModal read-only mode', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 15432;
        driverState.multiDatabase = false;
        vi.mocked(invoke).mockResolvedValue('ok');
        sshMocks.loadSshConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
    });

    it('explains why a legacy plugin cannot enable protected execution', async () => {
        renderModal(createInitialConnection({driver: 'postgresql', host: 'localhost'}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        expect(screen.getByRole('checkbox', {name: 'readOnly.label'})).toBeDisabled();
        expect(screen.getByText('readOnly.unsupported')).toBeInTheDocument();
    });

    it('retains a saved policy after a plugin loses support and permits explicitly disabling it', async () => {
        renderModal(
            createInitialConnection({driver: 'postgresql', host: 'localhost', read_only: true}),
        );
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        const checkbox = screen.getByRole('checkbox', {name: 'readOnly.label'});
        expect(checkbox).toBeChecked();
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(screen.getAllByText('readOnly.unsupported').length).toBeGreaterThan(1),
        );
        expect(invoke).not.toHaveBeenCalledWith('update_connection', expect.anything());
        fireEvent.click(checkbox);
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({read_only: false}),
                }),
            ),
        );
    });
});

describe('NewConnectionModal query timeout', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        driverState.defaultPort = 15432;
        driverState.multiDatabase = false;
        vi.mocked(invoke).mockResolvedValue('ok');
        sshMocks.loadSshConnections.mockResolvedValue([]);
        eventMocks.listen.mockResolvedValue(eventMocks.unlisten);
        k8sMocks.loadK8sConnections.mockResolvedValue([]);
    });

    function queryTimeoutInput() {
        const label = screen.getByText('newConnection.queryTimeout');
        return label.parentElement!.querySelector('input')!;
    }

    it('saves the timeout for the built-in PostgreSQL driver', async () => {
        renderModal(createInitialConnection({driver: 'postgres', host: 'localhost'}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        fireEvent.change(queryTimeoutInput(), {target: {value: '30'}});
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.objectContaining({query_timeout_secs: 30}),
                }),
            ),
        );
    });

    it('drops the timeout when the field is cleared', async () => {
        renderModal(
            createInitialConnection({
                driver: 'postgres',
                host: 'localhost',
                query_timeout_secs: 30,
            }),
        );
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        expect(queryTimeoutInput()).toHaveValue(30);
        fireEvent.change(queryTimeoutInput(), {target: {value: ''}});
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.not.objectContaining({query_timeout_secs: expect.anything()}),
                }),
            ),
        );
    });

    it('is not offered for drivers that do not declare query_timeout', async () => {
        renderModal(createInitialConnection({host: 'localhost'}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        expect(screen.getByText('newConnection.connectTimeout')).toBeInTheDocument();
        expect(screen.queryByText('newConnection.queryTimeout')).not.toBeInTheDocument();
    });

    it('is not offered for a postgres-dialect plugin that does not declare query_timeout', async () => {
        renderModal(createInitialConnection({driver: 'postgresql', host: 'localhost'}));
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        // Connect timeout still follows the dialect; query timeout needs the capability.
        expect(screen.getByText('newConnection.connectTimeout')).toBeInTheDocument();
        expect(screen.queryByText('newConnection.queryTimeout')).not.toBeInTheDocument();
    });

    it('does not re-save a stale timeout on an unsupported plugin connection', async () => {
        renderModal(
            createInitialConnection({
                driver: 'postgresql',
                host: 'localhost',
                query_timeout_secs: 45,
            }),
        );
        fireEvent.click(await screen.findByText('newConnection.advanced'));
        expect(screen.queryByText('newConnection.queryTimeout')).not.toBeInTheDocument();
        fireEvent.click(screen.getByText('newConnection.save'));
        await waitFor(() =>
            expect(invoke).toHaveBeenCalledWith(
                'update_connection',
                expect.objectContaining({
                    params: expect.not.objectContaining({query_timeout_secs: expect.anything()}),
                }),
            ),
        );
    });
});
