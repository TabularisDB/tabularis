import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {GenerateTestRowsModal} from '@/components/modals/GenerateTestRowsModal';

const mocks = vi.hoisted(() => ({
    call: vi.fn(),
    showAlert: vi.fn(),
    guard: vi.fn().mockResolvedValue(true),
    activeDriver: 'postgres',
    activeCapabilities: {
        schemas: true,
        views: true,
        routines: false,
        file_based: false,
        folder_based: false,
        identifier_quote: '"',
        alter_primary_key: true,
        sql_dialect: 'postgres' as const,
        readonly: false,
    },
    activeSchema: 'public',
}));

vi.mock('lucide-react', (importOriginal) => importOriginal());
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => mocks}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeDriver: mocks.activeDriver,
        activeCapabilities: mocks.activeCapabilities,
        activeSchema: mocks.activeSchema,
    }),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.showAlert})}));
vi.mock('@/hooks/useProductionGuard', () => ({useProductionGuard: () => mocks.guard}));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: (key: string) => key})}));

describe('GenerateTestRowsModal', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.guard.mockResolvedValue(true);
        mocks.activeCapabilities.readonly = false;
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'id',
                        data_type: 'integer',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: true,
                    },
                    {
                        name: 'email',
                        data_type: 'varchar',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'org_id',
                        data_type: 'integer',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys') {
                return [
                    {
                        name: 'fk_org',
                        column_name: 'org_id',
                        ref_table: 'orgs',
                        ref_column: 'id',
                    },
                ];
            }
            if (cmd === 'execute_query') {
                return {columns: ['id'], rows: [[10], [20]]};
            }
            return null;
        });
    });

    it('reports empty FK parent tables and blocks non-nullable FK insert', async () => {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'org_id',
                        data_type: 'integer',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys') {
                return [
                    {
                        name: 'fk_org',
                        column_name: 'org_id',
                        ref_table: 'orgs',
                        ref_column: 'id',
                    },
                ];
            }
            if (cmd === 'execute_query') {
                return {columns: ['id'], rows: []};
            }
            return null;
        });

        render(
            <GenerateTestRowsModal
                isOpen
                onClose={vi.fn()}
                connectionId="conn-1"
                tableName="users"
            />,
        );

        expect(await screen.findByText('testRows.emptyForeignKeyParent')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'testRows.insertButton'})).toBeDisabled();
    });

    it('respects production guard and commits batched inserts inside one transaction', async () => {
        const onSuccess = vi.fn();
        const onClose = vi.fn();

        render(
            <GenerateTestRowsModal
                isOpen
                onClose={onClose}
                onSuccess={onSuccess}
                connectionId="conn-1"
                tableName="users"
            />,
        );

        const insertBtn = await screen.findByRole('button', {name: 'testRows.insertButton'});
        fireEvent.change(screen.getByLabelText('testRows.rowCount'), {target: {value: '3'}});
        fireEvent.change(screen.getByLabelText('testRows.seedLabel'), {target: {value: 'seed-1'}});
        fireEvent.click(insertBtn);

        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

        const execCalls = mocks.call.mock.calls.filter(([cmd]) => cmd === 'execute_query');
        const queries = execCalls.map(([, payload]) => (payload as {query: string}).query);
        expect(queries[1]).toBe('BEGIN');
        expect(queries[2]).toMatch(/^INSERT INTO "public"\."users" \("email", "org_id"\) VALUES /);
        expect(queries[3]).toBe('COMMIT');
        expect(mocks.call).toHaveBeenCalledWith(
            'release_query_session',
            expect.objectContaining({connectionId: 'conn-1'}),
        );
        expect(onSuccess).toHaveBeenCalledTimes(1);
    });

    it('disables insert on read-only connections', async () => {
        mocks.activeCapabilities.readonly = true;

        render(
            <GenerateTestRowsModal
                isOpen
                onClose={vi.fn()}
                connectionId="conn-ro"
                tableName="users"
            />,
        );

        expect(await screen.findByText('testRows.readonlyNotice')).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'testRows.insertButton'})).toBeDisabled();
    });
});
