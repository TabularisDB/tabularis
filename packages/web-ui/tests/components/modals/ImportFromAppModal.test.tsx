import {describe, it, expect, vi, beforeEach} from 'vitest';
import {render, screen, fireEvent, waitFor} from '@testing-library/react';
import {ImportFromAppModal} from '@/components/modals/ImportFromAppModal';

const mocks = vi.hoisted(() => ({
    call: vi.fn(),
    chooseInputFile: vi.fn(),
    chooseServerPath: vi.fn(),
    supports: vi.fn(),
    readInputFile: vi.fn(),
    openExternalUrl: vi.fn(),
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({connectionGroups: []}),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => mocks,
}));

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({
        negotiation: {environment: 'tauri'},
        supports: mocks.supports,
        chooseInputFile: mocks.chooseInputFile,
        chooseServerPath: mocks.chooseServerPath,
        readInputFile: mocks.readInputFile,
        openExternalUrl: mocks.openExternalUrl,
    }),
}));

vi.mock('@/components/ui/Select', () => ({
    Select: () => null,
}));

const TAB_PAYLOAD = {
    version: 1,
    groups: [],
    connections: [{id: 'c1', name: 'Prod'}],
};

const PREVIEW = {
    sourceName: 'Tabularis',
    credentialsAborted: false,
    items: [
        {
            index: 0,
            name: 'Prod',
            driverId: 'postgres',
            driverInstalled: true,
            host: 'db',
            port: 5432,
            database: 'app',
            username: 'u',
            hasSsh: false,
            hasPassword: false,
            status: {kind: 'ready'},
        },
    ],
};

function renderModal(onImported = vi.fn(), onClose = vi.fn()) {
    render(<ImportFromAppModal isOpen={true} onClose={onClose} onImported={onImported} />);
    return {onImported, onClose};
}

async function clickContinue() {
    fireEvent.click(await screen.findByText('common.continue'));
}

function passwordInput(): HTMLInputElement {
    const input = document.querySelector<HTMLInputElement>('input[type="password"]');
    if (!input) throw new Error('password input not rendered');
    return input;
}

describe('ImportFromAppModal — Tabularis JSON import', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.chooseInputFile.mockResolvedValue({
            name: 'export.json',
            reference: '/tmp/export.json',
        });
        mocks.readInputFile.mockResolvedValue(
            new TextEncoder().encode(JSON.stringify(TAB_PAYLOAD)),
        );
        mocks.call.mockImplementation((command: string) => {
            if (command === 'list_connection_import_sources') return Promise.resolve([]);
            if (command === 'preview_tabularis_import_file') {
                return Promise.resolve({kind: 'preview', preview: PREVIEW});
            }
            return Promise.resolve(undefined);
        });
    });

    it('previews a plaintext export through an opaque file reference, then applies', async () => {
        const {onImported, onClose} = renderModal();

        await clickContinue();

        await waitFor(() => {
            expect(mocks.call).toHaveBeenCalledWith('preview_tabularis_import_file', {
                file: {kind: 'serverPath', path: '/tmp/export.json'},
            });
        });
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.click(await screen.findByText('connections.importFromApp.importCount'));

        await waitFor(() => {
            expect(mocks.call).toHaveBeenCalledWith('apply_prepared_tabularis_import', {
                resolutions: [{index: 0, action: 'import', groupId: ''}],
            });
        });
        expect(onImported).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('shows socket endpoints and keeps TLS warnings alongside duplicate actions', async () => {
        const preview = {
            ...PREVIEW,
            items: [
                {
                    ...PREVIEW.items[0],
                    host: 'localhost',
                    unixSocketPath: ' /tmp/.s.PGSQL.5432 ',
                    hasSsh: true,
                    sshEndpoint: {host: 'jump.example', port: 2222, user: 'ops'},
                },
                {
                    ...PREVIEW.items[0],
                    index: 1,
                    name: 'Reporting',
                    host: '192.0.2.1',
                    unixSocketPath: '  ',
                    status: {
                        kind: 'duplicate',
                        existingId: 'old',
                        existingName: 'Existing',
                        warnings: ['Check the TLS name'],
                    },
                },
            ],
        };
        mocks.call.mockImplementation(async (command: string) => {
            if (command === 'list_connection_import_sources') return [];
            if (command === 'preview_tabularis_import_file') return {kind: 'preview', preview};
        });
        renderModal();
        await clickContinue();
        expect(
            await screen.findByText(/SSH ops@jump\.example:2222 → \/tmp\/\.s\.PGSQL\.5432/),
        ).toBeInTheDocument();
        expect(screen.getByText(/192\.0\.2\.1:5432/)).toBeInTheDocument();
        expect(screen.queryByText(/localhost:5432/)).toBeNull();
        expect(screen.getByText('Check the TLS name')).toBeInTheDocument();
        expect(screen.getByText('connections.importFromApp.duplicateOf')).toBeInTheDocument();
        fireEvent.click(screen.getByText('connections.importFromApp.importCount'));
        await waitFor(() => {
            expect(mocks.call).toHaveBeenCalledWith('apply_prepared_tabularis_import', {
                resolutions: [
                    {index: 0, action: 'import', groupId: ''},
                    {index: 1, action: 'skip'},
                ],
            });
        });
    });

    it('prompts for a password before the backend decrypts and previews', async () => {
        mocks.call.mockImplementation((command: string, request?: {password?: string}) => {
            if (command === 'list_connection_import_sources') return Promise.resolve([]);
            if (command === 'preview_tabularis_import_file') {
                return Promise.resolve(
                    request?.password
                        ? {kind: 'preview', preview: PREVIEW}
                        : {kind: 'passwordRequired'},
                );
            }
            return Promise.resolve(undefined);
        });
        renderModal();

        await clickContinue();
        await waitFor(() => expect(passwordInput()).toBeInTheDocument());

        fireEvent.change(passwordInput(), {target: {value: 'hunter2'}});
        fireEvent.click(screen.getByText('connections.importPasswordModal.unlock'));

        await waitFor(() => {
            expect(mocks.call).toHaveBeenCalledWith('preview_tabularis_import_file', {
                file: {kind: 'serverPath', path: '/tmp/export.json'},
                password: 'hunter2',
            });
        });
        await screen.findByText('connections.importFromApp.importCount');
    });

    it('surfaces a wrong-password error and keeps the modal open', async () => {
        mocks.call.mockImplementation((command: string, request?: {password?: string}) => {
            if (command === 'list_connection_import_sources') return Promise.resolve([]);
            if (command === 'preview_tabularis_import_file') {
                return request?.password
                    ? Promise.reject('wrong password or corrupted file')
                    : Promise.resolve({kind: 'passwordRequired'});
            }
            return Promise.resolve(undefined);
        });
        const {onImported, onClose} = renderModal();

        await clickContinue();
        await waitFor(() => expect(passwordInput()).toBeInTheDocument());
        fireEvent.change(passwordInput(), {target: {value: 'bad'}});
        fireEvent.click(screen.getByText('connections.importPasswordModal.unlock'));

        await waitFor(() => {
            expect(screen.getByText(/wrong password or corrupted file/)).toBeInTheDocument();
        });
        expect(onImported).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });
});

describe('ImportFromAppModal — Project Configuration import', () => {
    const PROJECT_CONFIG_SOURCE = {
        id: 'project_config',
        displayName: 'Project Configuration (.env / Compose)',
        available: false,
        connectionCount: 0,
        readsPasswordsFromKeychain: false,
        needsFile: false,
        manualPathSupported: true,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.chooseServerPath.mockResolvedValue({
            reference: '/projects/my-app',
        });
        mocks.chooseInputFile.mockResolvedValue({
            name: '.env',
            reference: '/projects/my-app/.env',
        });
        mocks.readInputFile.mockResolvedValue(
            new TextEncoder().encode('DATABASE_URL=postgres://localhost/app'),
        );
        mocks.call.mockImplementation((command: string) => {
            if (command === 'list_connection_import_sources') {
                return Promise.resolve([PROJECT_CONFIG_SOURCE]);
            }
            if (command === 'preview_connection_import') {
                return Promise.resolve(PREVIEW);
            }
            return Promise.resolve(undefined);
        });
    });

    it('prompts for directory selection when server path is supported (desktop)', async () => {
        mocks.supports.mockImplementation((cap: string) => cap === 'chooseServerPath');
        renderModal();

        // Select the Project Configuration source radio/item
        const sourceButton = await screen.findByText('Project Configuration (.env / Compose)');
        fireEvent.click(sourceButton);

        await clickContinue();

        await waitFor(() => {
            expect(mocks.chooseServerPath).toHaveBeenCalledWith({kind: 'directory'});
            expect(mocks.call).toHaveBeenCalledWith('preview_connection_import', {
                sourceId: 'project_config',
                includePasswords: true,
                file: {kind: 'serverPath', path: '/projects/my-app'},
            });
        });
    });

    it('falls back to input file upload when chooseServerPath is unsupported (web)', async () => {
        mocks.supports.mockReturnValue(false);
        renderModal();

        const sourceButton = await screen.findByText('Project Configuration (.env / Compose)');
        fireEvent.click(sourceButton);

        await clickContinue();

        await waitFor(() => {
            expect(mocks.chooseInputFile).toHaveBeenCalledWith({
                filters: [{name: 'Configuration Files', extensions: ['env', 'yaml', 'yml']}],
            });
            expect(mocks.call).toHaveBeenCalledWith('preview_connection_import', {
                sourceId: 'project_config',
                includePasswords: true,
                file: {kind: 'serverPath', path: '/projects/my-app/.env'},
            });
        });
    });
});

describe('ImportFromAppModal — source list', () => {
    const source = (id: string, displayName: string, extra: Record<string, unknown> = {}) => ({
        id,
        displayName,
        available: true,
        connectionCount: 1,
        readsPasswordsFromKeychain: false,
        needsFile: false,
        manualPathSupported: false,
        ...extra,
    });
    const SOURCES = [
        source('dbeaver', 'DBeaver', {available: false, connectionCount: 0}),
        source('datagrip', 'DataGrip', {available: false, connectionCount: 0, group: 'jetbrains'}),
        source('pycharm', 'PyCharm', {group: 'jetbrains'}),
        source('heidisql', 'HeidiSQL', {available: false, connectionCount: 0, needsFile: true}),
    ];
    const GROUP_LABEL = 'connections.importFromApp.groups.jetbrains';

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.call.mockImplementation((command: string) => {
            if (command === 'list_connection_import_sources') return Promise.resolve(SOURCES);
            return Promise.resolve(undefined);
        });
    });

    it('hides sources without data and shows the JetBrains IDEs group expanded', async () => {
        renderModal();

        const group = await screen.findByRole('button', {name: new RegExp(GROUP_LABEL)});
        expect(group.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByText('PyCharm')).toBeTruthy();
        expect(screen.getByText('HeidiSQL')).toBeTruthy();
        expect(screen.queryByText('DBeaver')).toBeNull();
        expect(screen.queryByText('DataGrip')).toBeNull();
    });

    it('opens the wiki list of all import sources', async () => {
        renderModal();

        const link = await screen.findByRole('link', {
            name: 'connections.importFromApp.viewAllSources',
        });
        expect(link.getAttribute('href')).toBe(
            'https://tabularis.dev/wiki/connections#import-from-other-sql-clients-beta',
        );
        expect(fireEvent.click(link)).toBe(false);

        expect(mocks.openExternalUrl).toHaveBeenCalledWith(
            'https://tabularis.dev/wiki/connections#import-from-other-sql-clients-beta',
        );
    });

    it('collapses the group on click', async () => {
        renderModal();

        const group = await screen.findByRole('button', {name: new RegExp(GROUP_LABEL)});
        fireEvent.click(group);

        expect(group.getAttribute('aria-expanded')).toBe('false');
        expect(screen.getByRole('group', {hidden: true}).hidden).toBe(true);
    });

    it('filters the sources by the search text', async () => {
        renderModal();

        const search = await screen.findByLabelText('connections.importFromApp.searchLabel');
        fireEvent.change(search, {target: {value: 'heidi'}});

        expect(screen.getByText('HeidiSQL')).toBeTruthy();
        expect(screen.queryByText('PyCharm')).toBeNull();
        expect(screen.queryByText('Tabularis')).toBeNull();

        fireEvent.change(search, {target: {value: 'oracle'}});
        expect(screen.getByText('connections.importFromApp.noSourcesMatch')).toBeTruthy();
    });

    it('disables Continue while the search hides the selected source', async () => {
        renderModal();

        const search = await screen.findByLabelText('connections.importFromApp.searchLabel');
        fireEvent.change(search, {target: {value: 'heidi'}});

        const continueButton = screen.getByText('common.continue').closest('button');
        expect(continueButton?.disabled).toBe(true);
        if (continueButton) fireEvent.click(continueButton);
        expect(mocks.chooseInputFile).not.toHaveBeenCalled();
    });

    it('opens a collapsed group when the user searches', async () => {
        renderModal();

        const group = await screen.findByRole('button', {name: new RegExp(GROUP_LABEL)});
        fireEvent.click(group);
        expect(group.getAttribute('aria-expanded')).toBe('false');

        fireEvent.change(screen.getByLabelText('connections.importFromApp.searchLabel'), {
            target: {value: 'pych'},
        });

        const expandedGroup = screen.getByRole('button', {name: new RegExp(GROUP_LABEL)});
        expect(expandedGroup.getAttribute('aria-expanded')).toBe('true');
        expect(screen.getByRole('group', {hidden: true}).hidden).toBe(false);
    });

    it('marks the selected source as pressed', async () => {
        renderModal();

        const pycharm = (await screen.findByText('PyCharm')).closest('button');
        expect(pycharm?.getAttribute('aria-pressed')).toBe('false');
        if (pycharm) fireEvent.click(pycharm);
        expect(pycharm?.getAttribute('aria-pressed')).toBe('true');
    });

    it('disables Continue while a collapsed group hides the selected source', async () => {
        renderModal();

        fireEvent.click(await screen.findByText('PyCharm'));
        const continueButton = screen.getByText('common.continue').closest('button');
        expect(continueButton?.disabled).toBe(false);

        fireEvent.click(screen.getByRole('button', {name: new RegExp(GROUP_LABEL)}));
        expect(continueButton?.disabled).toBe(true);
    });
});
