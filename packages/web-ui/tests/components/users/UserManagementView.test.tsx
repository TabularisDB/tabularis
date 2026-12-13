import {render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import type {DbPrivilegeCatalog, DbUserGrantSet, DbUserInfo} from '@/api/contract';
import {UserManagementView} from '@/components/users/UserManagementView';

const mockCall = vi.fn();
const mockConfirm = vi.fn();
const mockClient = {
    call: mockCall,
};
const mockDatabase = {
    selectedDatabases: ['appdb', 'analytics'],
};
const mockPlatform = {};

vi.mock('lucide-react', () => ({
    Check: () => null,
    ChevronDown: () => null,
    Globe: () => null,
    KeyRound: () => null,
    Loader2: () => null,
    Lock: () => null,
    Plus: () => null,
    RefreshCw: () => null,
    Search: () => null,
    Table2: () => null,
    Trash2: () => null,
    UserRound: () => null,
    X: () => null,
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => mockClient,
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => mockDatabase,
}));

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => mockPlatform,
}));

vi.mock('@/platform/dialogs', () => ({
    bindPlatformConfirm: () => mockConfirm,
}));

const PG_CATALOG: DbPrivilegeCatalog = {
    database: ['ALL PRIVILEGES', 'CONNECT', 'CREATE', 'TEMPORARY', 'GRANT OPTION'],
    global: ['LOGIN', 'SUPERUSER', 'CREATEDB', 'CREATEROLE', 'INHERIT', 'REPLICATION', 'BYPASSRLS'],
    table: [
        'ALL PRIVILEGES',
        'SELECT',
        'INSERT',
        'UPDATE',
        'DELETE',
        'TRUNCATE',
        'REFERENCES',
        'TRIGGER',
        'GRANT OPTION',
    ],
    schema: ['ALL PRIVILEGES', 'USAGE', 'CREATE', 'GRANT OPTION'],
    supports_host: false,
};

const MYSQL_CATALOG: DbPrivilegeCatalog = {
    database: ['ALL PRIVILEGES', 'SELECT', 'INSERT', 'CREATE'],
    global: ['SUPER', 'RELOAD'],
    table: ['ALL PRIVILEGES', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'],
    schema: [],
    supports_host: true,
};

describe('UserManagementView', () => {
    let user: ReturnType<typeof userEvent.setup>;

    beforeEach(() => {
        vi.clearAllMocks();
        user = userEvent.setup();
        mockConfirm.mockResolvedValue(true);
    });

    it('renders hostless PostgreSQL roles with badges and role/schema/table scopes', async () => {
        const users: DbUserInfo[] = [
            {user: 'postgres', host: '', locked: false, can_login: true, is_superuser: true},
            {user: 'readonly_group', host: '', locked: true, can_login: false, is_superuser: false},
        ];
        const grantSets: DbUserGrantSet[] = [
            {database: null, schema: null, table: null, privileges: ['LOGIN', 'INHERIT']},
            {database: null, schema: 'public', table: null, privileges: ['USAGE']},
            {database: null, schema: 'public', table: 'orders', privileges: ['SELECT']},
        ];

        mockCall.mockImplementation(async (command: string) => {
            if (command === 'get_db_privilege_catalog') return PG_CATALOG;
            if (command === 'get_db_users') return users;
            if (command === 'get_db_user_grants') {
                return ['ALTER ROLE "readonly_group" WITH NOLOGIN INHERIT'];
            }
            if (command === 'get_db_user_privileges') return grantSets;
            return null;
        });

        render(<UserManagementView connectionId="pg-conn" isActive={true} />);

        const groupBtn = await screen.findByRole('button', {name: /readonly_group/});
        expect(groupBtn.textContent).not.toContain('@');
        expect(within(groupBtn).getByText('userManagement.noLogin')).toBeInTheDocument();

        const superBtn = screen.getByRole('button', {name: /postgres/});
        expect(within(superBtn).getByText('userManagement.superuser')).toBeInTheDocument();

        await user.click(groupBtn);

        await waitFor(() => {
            expect(screen.getByText('userManagement.roleAttributesScope')).toBeInTheDocument();
        });
        expect(screen.getByText('userManagement.schemaScope')).toBeInTheDocument();
        expect(screen.getByText('public.orders')).toBeInTheDocument();

        // Role attributes scope card only includes catalog.global (not CONNECT from database scope)
        const roleCard = screen
            .getByText('userManagement.roleAttributesScope')
            .closest('div.rounded-lg') as HTMLElement;
        expect(within(roleCard).getByLabelText('CREATEDB')).toBeInTheDocument();
        expect(within(roleCard).queryByLabelText('CONNECT')).not.toBeInTheDocument();

        // Toggle CREATE on the SCHEMA scope card and apply
        const schemaCard = screen
            .getByText('userManagement.schemaScope')
            .closest('div.rounded-lg') as HTMLElement;
        await user.click(within(schemaCard).getByLabelText('CREATE'));
        await user.click(within(schemaCard).getByRole('button', {name: 'userManagement.apply'}));

        await waitFor(() => {
            expect(mockCall).toHaveBeenCalledWith('apply_db_user_privileges', {
                connectionId: 'pg-conn',
                user: 'readonly_group',
                host: '',
                database: null,
                schema: 'public',
                table: null,
                privileges: ['CREATE'],
                grant: true,
            });
        });
    });

    it('creates hostless roles with login flag and adds schema scopes cleanly', async () => {
        mockCall.mockImplementation(async (command: string) => {
            if (command === 'get_db_privilege_catalog') return PG_CATALOG;
            if (command === 'get_db_users') {
                return [{user: 'app_role', host: '', locked: true, can_login: false}];
            }
            if (command === 'get_db_user_grants') return [];
            if (command === 'get_db_user_privileges') return [];
            return null;
        });

        render(<UserManagementView connectionId="pg-conn" isActive={true} />);

        await screen.findByRole('button', {name: /app_role/});

        // Open New user form: no @host field, login checkbox present
        await user.click(screen.getByTitle('userManagement.newUser'));
        expect(screen.queryByPlaceholderText('%')).not.toBeInTheDocument();
        const loginCheckbox = screen.getByLabelText('userManagement.canLogin');
        expect(loginCheckbox).toBeChecked();

        await user.type(screen.getByPlaceholderText('userManagement.userPlaceholder'), 'etl_role');
        await user.type(
            screen.getByPlaceholderText('userManagement.passwordPlaceholder'),
            'secret',
        );
        await user.click(loginCheckbox); // uncheck LOGIN -> login: false
        await user.click(screen.getByRole('button', {name: 'userManagement.create'}));

        await waitFor(() => {
            expect(mockCall).toHaveBeenCalledWith('create_db_user', {
                connectionId: 'pg-conn',
                user: 'etl_role',
                host: '',
                password: 'secret',
                login: false,
            });
        });

        // Add a new schema scope via the schema/database switcher
        await user.click(screen.getByRole('button', {name: 'userManagement.addScope'}));
        await user.click(screen.getByRole('button', {name: 'userManagement.scopeType'}));
        await user.click(screen.getByRole('option', {name: 'userManagement.scopeSchemaOption'}));
        await user.type(screen.getByLabelText('userManagement.scopeSchemaOption'), 'analytics');
        await user.click(screen.getByRole('button', {name: 'userManagement.add'}));

        const schemaCard = screen
            .getByText('userManagement.schemaScope')
            .closest('div.rounded-lg') as HTMLElement;
        await user.click(within(schemaCard).getByLabelText('USAGE'));
        await user.click(within(schemaCard).getByRole('button', {name: 'userManagement.apply'}));

        await waitFor(() => {
            expect(mockCall).toHaveBeenCalledWith('apply_db_user_privileges', {
                connectionId: 'pg-conn',
                user: 'etl_role',
                host: '',
                database: null,
                schema: 'analytics',
                table: null,
                privileges: ['USAGE'],
                grant: true,
            });
        });
    });

    it('preserves user@host format and payloads for MySQL connections', async () => {
        mockCall.mockImplementation(async (command: string) => {
            if (command === 'get_db_privilege_catalog') return MYSQL_CATALOG;
            if (command === 'get_db_users') {
                return [{user: 'app', host: '%', locked: false}];
            }
            if (command === 'get_db_user_grants') return ['GRANT SELECT ON `appdb`.* TO `app`@`%`'];
            if (command === 'get_db_user_privileges') {
                return [{database: 'appdb', table: null, privileges: ['SELECT']}];
            }
            return null;
        });

        render(<UserManagementView connectionId="mysql-conn" isActive={true} />);

        const accBtn = await screen.findByRole('button', {name: /app@%/});
        expect(accBtn).toBeInTheDocument();

        await user.click(screen.getByTitle('userManagement.newUser'));
        expect(screen.getByPlaceholderText('%')).toBeInTheDocument();
        expect(screen.queryByLabelText('userManagement.canLogin')).not.toBeInTheDocument();

        await user.type(screen.getByPlaceholderText('userManagement.userPlaceholder'), 'writer');
        await user.type(screen.getByPlaceholderText('userManagement.passwordPlaceholder'), 'pw');
        await user.click(screen.getByRole('button', {name: 'userManagement.create'}));

        await waitFor(() => {
            expect(mockCall).toHaveBeenCalledWith('create_db_user', {
                connectionId: 'mysql-conn',
                user: 'writer',
                host: '%',
                password: 'pw',
            });
        });
    });

    it('keeps literal "*" schema separate, strips LOGIN when unchecked, and refreshes role badges', async () => {
        let superuserGranted = false;
        let canLogin = false;

        mockCall.mockImplementation(async (command: string, payload?: Record<string, unknown>) => {
            if (command === 'get_db_privilege_catalog') return PG_CATALOG;
            if (command === 'get_db_users') {
                return [
                    {
                        user: 'svc',
                        host: '',
                        locked: !canLogin,
                        can_login: canLogin,
                        is_superuser: superuserGranted,
                    },
                ];
            }
            if (command === 'get_db_user_grants') return [];
            if (command === 'get_db_user_privileges') {
                const privs = ['INHERIT'];
                if (canLogin) privs.push('LOGIN');
                if (superuserGranted) privs.push('SUPERUSER');
                return [
                    {database: null, schema: null, table: null, privileges: privs},
                    {database: null, schema: '*', table: null, privileges: ['USAGE']},
                ];
            }
            if (command === 'apply_db_user_privileges') {
                const applied = payload?.privileges as string[];
                if (applied.includes('SUPERUSER')) {
                    superuserGranted = Boolean(payload?.grant);
                }
                if (applied.includes('LOGIN')) {
                    canLogin = Boolean(payload?.grant);
                }
            }
            return null;
        });

        render(<UserManagementView connectionId="pg-conn" isActive={true} />);

        // Literal '*' schema must render separately from the mandatory global role card.
        const svcBtn = await screen.findByRole('button', {name: /svc/});
        await user.click(svcBtn);
        await waitFor(() => {
            expect(screen.getByText('userManagement.roleAttributesScope')).toBeInTheDocument();
        });
        expect(screen.getByText('userManagement.schemaScope')).toBeInTheDocument();

        // Grant SUPERUSER on the role card -> metadata refreshes and badges appear.
        const roleCard = screen
            .getByText('userManagement.roleAttributesScope')
            .closest('div.rounded-lg') as HTMLElement;
        await user.click(within(roleCard).getByLabelText('SUPERUSER'));
        await user.click(within(roleCard).getByRole('button', {name: 'userManagement.apply'}));

        await waitFor(() => {
            expect(screen.getAllByText('userManagement.superuser').length).toBeGreaterThanOrEqual(
                2,
            );
        });

        // Create role: selecting LOGIN then unchecking Can log in clears LOGIN and disables it.
        await user.click(screen.getByTitle('userManagement.newUser'));
        const createPanel = screen
            .getByRole('heading', {name: 'userManagement.newUser'})
            .closest('div.max-w-2xl') as HTMLElement;
        await user.type(
            within(createPanel).getByPlaceholderText('userManagement.userPlaceholder'),
            'nologin_role',
        );
        await user.click(within(createPanel).getByLabelText('LOGIN'));
        await user.click(within(createPanel).getByLabelText('SUPERUSER'));
        await user.click(within(createPanel).getByLabelText('userManagement.canLogin'));
        expect(within(createPanel).getByLabelText('LOGIN')).toBeDisabled();
        expect(within(createPanel).getByLabelText('LOGIN')).not.toBeChecked();

        await user.click(within(createPanel).getByRole('button', {name: 'userManagement.create'}));

        await waitFor(() => {
            expect(mockCall).toHaveBeenCalledWith('apply_db_user_privileges', {
                connectionId: 'pg-conn',
                user: 'nologin_role',
                host: '',
                database: null,
                table: null,
                privileges: ['SUPERUSER'],
                grant: true,
            });
        });
    });
});
