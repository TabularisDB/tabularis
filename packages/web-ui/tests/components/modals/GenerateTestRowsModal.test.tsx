import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {GenerateTestRowsModal} from '@/components/modals/GenerateTestRowsModal';

const mocks = vi.hoisted(() => ({
    call: vi.fn(),
    subscribe: vi.fn().mockResolvedValue(() => {}),
    showAlert: vi.fn(),
    guard: vi.fn().mockResolvedValue(true),
    t: vi.fn((key: string, _opts?: Record<string, unknown>) => key),
    activeDriver: 'sqlite',
    activeCapabilities: {
        schemas: true,
        views: true,
        routines: false,
        file_based: true,
        folder_based: false,
        identifier_quote: '"',
        alter_primary_key: true,
        sql_dialect: 'sqlite' as const,
        readonly: false,
        transactional_batch: true,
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
vi.mock('react-i18next', () => ({useTranslation: () => ({t: mocks.t})}));

describe('GenerateTestRowsModal', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.guard.mockResolvedValue(true);
        mocks.subscribe.mockResolvedValue(() => {});
        mocks.activeCapabilities.readonly = false;
        mocks.activeCapabilities.transactional_batch = true;
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'execute_transactional_batch') {
                return {
                    completedBatches: 1,
                    totalBatches: 1,
                    cancelled: false,
                    rollbackError: null,
                };
            }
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

    it('respects production guard and commits batched inserts via execute_transactional_batch', async () => {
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

        const txCall = mocks.call.mock.calls.find(([cmd]) => cmd === 'execute_transactional_batch');
        expect(txCall).toBeDefined();
        const [, payload, options] = txCall!;
        expect(payload).toMatchObject({
            connectionId: 'conn-1',
            schema: 'public',
        });
        expect((payload as {queries: string[]}).queries).toHaveLength(1);
        expect((payload as {queries: string[]}).queries[0]).toMatch(
            /^INSERT INTO "public"\."users" \("email", "org_id"\) VALUES /,
        );
        expect((payload as {queryRequestId: string}).queryRequestId).toBeTruthy();
        expect(options).toMatchObject({
            requestId: (payload as {queryRequestId: string}).queryRequestId,
            cancellationId: (payload as {queryRequestId: string}).queryRequestId,
        });
        expect(onSuccess).toHaveBeenCalledTimes(1);
    });

    it('separates FK sampling errors from empty parent notices', async () => {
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
                    {name: 'fk_org', column_name: 'org_id', ref_table: 'orgs', ref_column: 'id'},
                ];
            }
            if (cmd === 'execute_query') {
                throw new Error('permission denied for table orgs');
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

        expect(await screen.findByText('testRows.foreignKeySampleError')).toBeInTheDocument();
        expect(screen.queryByText('testRows.emptyForeignKeyParent')).not.toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'testRows.insertButton'})).toBeDisabled();
    });

    it('gates insertion when driver does not advertise transactional_batch support', async () => {
        mocks.activeCapabilities.transactional_batch = false;

        render(
            <GenerateTestRowsModal
                isOpen
                onClose={vi.fn()}
                connectionId="conn-no-tx"
                tableName="users"
            />,
        );

        expect(
            await screen.findByText('testRows.unsupportedTransactionNotice'),
        ).toBeInTheDocument();
        expect(screen.getByRole('button', {name: 'testRows.insertButton'})).toBeDisabled();
    });

    it('reports rollback failures instead of reporting rollback success and scopes cancel to queryRequestId', async () => {
        let resolveTx!: (val: unknown) => void;
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'email',
                        data_type: 'varchar',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys') {
                return [];
            }
            if (cmd === 'execute_transactional_batch') {
                return await new Promise((resolve) => {
                    resolveTx = resolve;
                });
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

        const insertBtn = await screen.findByRole('button', {name: 'testRows.insertButton'});
        fireEvent.click(insertBtn);

        await waitFor(() => expect(resolveTx).toBeTypeOf('function'));
        fireEvent.click(screen.getByRole('button', {name: 'common.close'}));

        const cancelCall = mocks.call.mock.calls.find(
            ([cmd]) => cmd === 'cancel_transactional_batch',
        );
        expect(cancelCall).toBeDefined();
        expect(
            (cancelCall![1] as {connectionId: string; queryRequestId?: string}).queryRequestId,
        ).toBeTruthy();

        resolveTx({
            completedBatches: 1,
            totalBatches: 2,
            cancelled: true,
            rollbackError: 'disk I/O error during rollback',
        });

        expect(await screen.findByText('testRows.cancelledRollbackFailed')).toBeInTheDocument();
        expect(screen.queryByText('testRows.cancelledRolledBack')).not.toBeInTheDocument();
    });

    it('ignores duplicate Insert clicks while production guard is pending', async () => {
        let resolveGuard!: (allowed: boolean) => void;
        mocks.guard.mockImplementation(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveGuard = resolve;
                }),
        );

        render(
            <GenerateTestRowsModal
                isOpen
                onClose={vi.fn()}
                connectionId="conn-prod"
                tableName="users"
            />,
        );

        const insertBtn = await screen.findByRole('button', {name: 'testRows.insertButton'});
        fireEvent.click(insertBtn);
        fireEvent.click(insertBtn);

        expect(mocks.guard).toHaveBeenCalledTimes(1);
        resolveGuard(false);
    });

    it('rejects fractional integer intervals containing no integer and safely handles constructor column name', async () => {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'constructor',
                        data_type: 'enum',
                        full_type: "enum('a','b')",
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'count',
                        data_type: 'integer',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys') return [];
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

        fireEvent.change(await screen.findByLabelText('testRows.minLabel'), {
            target: {value: '1.2'},
        });
        fireEvent.change(screen.getByLabelText('testRows.maxLabel'), {
            target: {value: '1.8'},
        });

        fireEvent.click(screen.getByRole('button', {name: 'testRows.insertButton'}));
        expect(await screen.findByText('testRows.invalidIntegerRange')).toBeInTheDocument();
        expect(mocks.call).not.toHaveBeenCalledWith(
            'execute_transactional_batch',
            expect.anything(),
            expect.anything(),
        );
    });

    // A unique integer over 1-5: the 5-row preview fits, 6 inserted rows cannot.
    function mockUniqueIntegerColumn() {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'n',
                        data_type: 'integer',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys') return [];
            if (cmd === 'get_indexes') {
                return [{name: 'uq_n', column_name: 'n', is_unique: true, is_primary: false}];
            }
            return null;
        });
    }

    async function renderUniqueIntegerModal(min: string, max: string) {
        render(
            <GenerateTestRowsModal
                isOpen
                onClose={vi.fn()}
                connectionId="conn-1"
                tableName="nums"
            />,
        );
        fireEvent.change(await screen.findByLabelText('testRows.minLabel'), {
            target: {value: min},
        });
        fireEvent.change(screen.getByLabelText('testRows.maxLabel'), {target: {value: max}});
        fireEvent.change(screen.getByLabelText('testRows.seedLabel'), {target: {value: 'fixed'}});
        fireEvent.change(screen.getByLabelText('testRows.rowCount'), {target: {value: '6'}});
        const insert = screen.getByRole('button', {name: 'testRows.insertButton'});
        await waitFor(() => expect(insert).toBeEnabled());
        return insert;
    }

    it('hides a repeated-key insert error once the settings change', async () => {
        mockUniqueIntegerColumn();
        const insert = await renderUniqueIntegerModal('1', '5');
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();

        fireEvent.click(insert);
        expect(await screen.findByRole('alert')).toHaveTextContent('testRows.repeatedUniqueKey');

        fireEvent.change(screen.getByLabelText('testRows.rowCount'), {target: {value: '5'}});
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(mocks.call).not.toHaveBeenCalledWith(
            'execute_transactional_batch',
            expect.anything(),
            expect.anything(),
        );
    });

    it('replaces an earlier invalid-range error with the repeated-key error', async () => {
        mockUniqueIntegerColumn();
        const insert = await renderUniqueIntegerModal('1.2', '1.8');
        fireEvent.click(insert);
        expect(await screen.findByRole('alert')).toHaveTextContent('testRows.invalidIntegerRange');

        fireEvent.change(screen.getByLabelText('testRows.minLabel'), {target: {value: '1'}});
        fireEvent.change(screen.getByLabelText('testRows.maxLabel'), {target: {value: '5'}});
        fireEvent.click(insert);
        await waitFor(() =>
            expect(screen.getByRole('alert')).toHaveTextContent('testRows.repeatedUniqueKey'),
        );
    });

    it('generates the SQLite rowid again when every other column is skipped', async () => {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'id',
                        data_type: 'INTEGER',
                        is_pk: true,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                    {
                        name: 'sku',
                        data_type: 'TEXT',
                        is_pk: false,
                        is_nullable: true,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys' || cmd === 'get_indexes') return [];
            return null;
        });
        render(
            <GenerateTestRowsModal
                isOpen
                onClose={vi.fn()}
                connectionId="conn-1"
                tableName="items"
            />,
        );
        const idKind = await screen.findByRole('button', {
            name: 'id testRows.generatorHeader',
        });
        expect(idKind).toHaveTextContent('testRows.kindSkip');

        fireEvent.click(screen.getByRole('button', {name: 'sku testRows.generatorHeader'}));
        fireEvent.click(screen.getByRole('option', {name: 'testRows.kindSkip'}));

        expect(idKind).toHaveTextContent('testRows.kindInteger');
        // Only NULLs, so SQLite numbers each row after the existing ones.
        expect(screen.getByRole('spinbutton', {name: 'id testRows.nullPercentHeader'})).toHaveValue(
            100,
        );
        expect(screen.getByRole('button', {name: 'testRows.insertButton'})).toBeEnabled();

        // Inserting sku again leaves the rowid to SQLite again.
        fireEvent.click(screen.getByRole('button', {name: 'sku testRows.generatorHeader'}));
        fireEvent.click(screen.getByRole('option', {name: 'testRows.kindText'}));
        expect(idKind).toHaveTextContent('testRows.kindSkip');

        // A generator the user picks for the rowid stays.
        fireEvent.click(idKind);
        fireEvent.click(screen.getByRole('option', {name: 'testRows.kindInteger'}));
        fireEvent.click(screen.getByRole('button', {name: 'sku testRows.generatorHeader'}));
        fireEvent.click(screen.getByRole('option', {name: 'testRows.kindSkip'}));
        fireEvent.click(screen.getByRole('button', {name: 'sku testRows.generatorHeader'}));
        fireEvent.click(screen.getByRole('option', {name: 'testRows.kindText'}));
        expect(idKind).toHaveTextContent('testRows.kindInteger');
    });

    it('shows a NOT NULL rowid as NOT NULL again once another column is inserted', async () => {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'id',
                        data_type: 'INTEGER',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'sku',
                        data_type: 'TEXT',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys' || cmd === 'get_indexes') return [];
            return null;
        });
        render(
            <GenerateTestRowsModal
                isOpen
                onClose={vi.fn()}
                connectionId="conn-1"
                tableName="items"
            />,
        );
        const idKind = await screen.findByRole('button', {
            name: 'id testRows.generatorHeader',
        });
        expect(screen.getByText('INTEGER')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', {name: 'sku testRows.generatorHeader'}));
        fireEvent.click(screen.getByRole('option', {name: 'testRows.kindSkip'}));
        expect(idKind).toHaveTextContent('testRows.kindInteger');

        fireEvent.click(screen.getByRole('button', {name: 'sku testRows.generatorHeader'}));
        fireEvent.click(screen.getByRole('option', {name: 'testRows.kindText'}));
        expect(idKind).toHaveTextContent('testRows.kindSkip');
        // The column info matches the schema again.
        expect(screen.getByText('INTEGER')).toBeInTheDocument();
        expect(screen.queryByText('INTEGER · NULL')).toBeNull();
    });

    it('inserts only NULLs into a SQLite rowid that is the only column', async () => {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'id',
                        data_type: 'INTEGER',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys' || cmd === 'get_indexes') return [];
            return null;
        });
        render(
            <GenerateTestRowsModal
                isOpen
                onClose={vi.fn()}
                connectionId="conn-1"
                tableName="items"
            />,
        );
        expect(
            await screen.findByRole('button', {name: 'id testRows.generatorHeader'}),
        ).toHaveTextContent('testRows.kindInteger');
        expect(screen.getByRole('spinbutton', {name: 'id testRows.nullPercentHeader'})).toHaveValue(
            100,
        );
    });

    it('preserves raw enum text while editing without stripping trailing commas', async () => {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'status',
                        data_type: 'enum',
                        full_type: "enum('active')",
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys') return [];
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

        const enumInput = (await screen.findByLabelText(
            'testRows.enumValuesLabel',
        )) as HTMLInputElement;
        fireEvent.change(enumInput, {target: {value: 'active, '}});
        expect(enumInput.value).toBe('active, ');
    });

    it('keeps a JSON object with commas as one enum value', async () => {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'status',
                        data_type: 'enum',
                        full_type: "enum('active')",
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys') return [];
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

        const enumInput = (await screen.findByLabelText(
            'testRows.enumValuesLabel',
        )) as HTMLInputElement;
        fireEvent.change(enumInput, {target: {value: '{"a":1,"b":2}, [1,2],x'}});
        fireEvent.blur(enumInput);
        expect(enumInput.value).toBe('{"a":1,"b":2}, [1,2], x');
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

    it('reports actual affectedRows from transactional batch result when lower than requested', async () => {
        mocks.call.mockImplementation(async (cmd: string) => {
            if (cmd === 'execute_transactional_batch') {
                return {
                    completedBatches: 1,
                    totalBatches: 1,
                    cancelled: false,
                    rollbackError: null,
                    affectedRows: 1,
                };
            }
            if (cmd === 'get_columns') {
                return [
                    {
                        name: 'email',
                        data_type: 'varchar',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (cmd === 'get_foreign_keys') return [];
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

        const insertBtn = await screen.findByRole('button', {name: 'testRows.insertButton'});
        fireEvent.change(screen.getByLabelText('testRows.rowCount'), {target: {value: '3'}});
        fireEvent.click(insertBtn);

        await waitFor(() =>
            expect(mocks.showAlert).toHaveBeenCalledWith(
                'testRows.insertSuccess',
                expect.objectContaining({kind: 'info'}),
            ),
        );
        expect(mocks.t).toHaveBeenCalledWith('testRows.insertSuccess', {
            count: 1,
            table: 'users',
        });
    });
});
