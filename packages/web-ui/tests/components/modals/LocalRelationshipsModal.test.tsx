import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {TableSchema} from '@/types/editor';
import type {LocalRelationship} from '@/types/localRelationships';
import {LocalRelationshipsModal} from '@/components/modals/LocalRelationshipsModal';
import {PlatformCapabilitiesContext} from '@/contexts/PlatformCapabilitiesContext';
import type {PlatformCapabilities} from '@/platform/capabilities';

const mocks = vi.hoisted(() => ({
    clientCall: vi.fn(),
    client: {} as {call: (...args: unknown[]) => unknown},
}));
mocks.client.call = (...args: unknown[]) => mocks.clientCall(...args);

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, opts?: Record<string, unknown>) =>
            opts && 'count' in opts ? `${key}:${opts.count}` : key,
    }),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => mocks.client,
}));

const TABLES: TableSchema[] = [
    {
        name: 'orders',
        columns: [
            {
                name: 'id',
                data_type: 'int',
                is_pk: true,
                is_nullable: false,
                is_auto_increment: true,
            },
            {
                name: 'customer_code',
                data_type: 'varchar',
                is_pk: false,
                is_nullable: true,
                is_auto_increment: false,
            },
        ],
        foreign_keys: [],
    },
    {
        name: 'customers',
        columns: [
            {
                name: 'id',
                data_type: 'int',
                is_pk: true,
                is_nullable: false,
                is_auto_increment: true,
            },
            {
                name: 'code',
                data_type: 'varchar',
                is_pk: false,
                is_nullable: false,
                is_auto_increment: false,
            },
        ],
        foreign_keys: [],
    },
];

const EXISTING: LocalRelationship = {
    id: 'rel-1',
    database: 'shop',
    sourceSchema: 'public',
    sourceTable: 'orders',
    sourceColumn: 'customer_code',
    targetSchema: 'public',
    targetTable: 'customers',
    targetColumn: 'code',
    name: 'orders_customer_code',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
};

describe('LocalRelationshipsModal', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('renders existing relationships and allows editing and deleting', async () => {
        const onChange = vi.fn();
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'update_local_relationship') {
                return {
                    relationships: [{...EXISTING, name: 'updated_label'}],
                };
            }
            if (command === 'delete_local_relationship') {
                return {relationships: []};
            }
            throw new Error(`unexpected ${command}`);
        });

        render(
            <LocalRelationshipsModal
                isOpen={true}
                onClose={() => {}}
                connectionId="conn-1"
                database="shop"
                schema="public"
                tables={TABLES}
                relationships={[EXISTING]}
                onRelationshipsChange={onChange}
            />,
        );

        expect(screen.getByText('orders.customer_code')).toBeInTheDocument();
        expect(screen.getByText('customers.code')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.edit'}));
        const labelInput = screen.getByLabelText('localRelationships.labelOptional');
        fireEvent.change(labelInput, {target: {value: 'updated_label'}});
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.saveChanges'}));

        await waitFor(() =>
            expect(mocks.clientCall).toHaveBeenCalledWith('update_local_relationship', {
                connectionId: 'conn-1',
                id: 'rel-1',
                relationship: expect.objectContaining({
                    sourceTable: 'orders',
                    sourceColumn: 'customer_code',
                    targetTable: 'customers',
                    targetColumn: 'code',
                    name: 'updated_label',
                }),
            }),
        );
        expect(onChange).toHaveBeenCalledWith([{...EXISTING, name: 'updated_label'}]);

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.delete'}));
        await waitFor(() =>
            expect(mocks.clientCall).toHaveBeenCalledWith('delete_local_relationship', {
                connectionId: 'conn-1',
                id: 'rel-1',
            }),
        );
        expect(onChange).toHaveBeenCalledWith([]);
    }, 15000);

    it('flags stale relationships when a column no longer exists', () => {
        const staleRel: LocalRelationship = {
            ...EXISTING,
            targetColumn: 'dropped_column',
        };
        render(
            <LocalRelationshipsModal
                isOpen={true}
                onClose={() => {}}
                connectionId="conn-1"
                database="shop"
                schema="public"
                tables={TABLES}
                relationships={[staleRel]}
            />,
        );

        expect(screen.getByText('localRelationships.stale.targetColumn')).toBeInTheDocument();
    });

    it('preserves cross-schema sourceSchema and targetSchema when editing a relationship', async () => {
        const crossSchemaRel: LocalRelationship = {
            ...EXISTING,
            sourceSchema: 'sales',
            targetSchema: 'core',
        };
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'update_local_relationship') {
                return {
                    relationships: [{...crossSchemaRel, name: 'cross_schema_fk'}],
                };
            }
            throw new Error(`unexpected ${command}`);
        });

        render(
            <LocalRelationshipsModal
                isOpen={true}
                onClose={() => {}}
                connectionId="conn-1"
                database="shop"
                schema="sales"
                tables={TABLES}
                relationships={[crossSchemaRel]}
            />,
        );

        expect(screen.getByText('core.customers.code')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.edit'}));
        const labelInput = screen.getByLabelText('localRelationships.labelOptional');
        fireEvent.change(labelInput, {target: {value: 'cross_schema_fk'}});
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.saveChanges'}));

        await waitFor(() =>
            expect(mocks.clientCall).toHaveBeenCalledWith('update_local_relationship', {
                connectionId: 'conn-1',
                id: 'rel-1',
                relationship: expect.objectContaining({
                    database: 'shop',
                    sourceSchema: 'sales',
                    targetSchema: 'core',
                    name: 'cross_schema_fk',
                }),
            }),
        );
    });

    it('updates targetSchema when targetTable changes while preserving untouched sourceSchema', async () => {
        const crossSchemaRel: LocalRelationship = {
            ...EXISTING,
            sourceSchema: 'sales',
            targetSchema: 'core',
            targetTable: 'legacy_customers',
            targetColumn: 'code',
        };
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'update_local_relationship') {
                return {
                    relationships: [
                        {
                            ...crossSchemaRel,
                            targetSchema: 'sales',
                            targetTable: 'customers',
                            targetColumn: 'code',
                        },
                    ],
                };
            }
            throw new Error(`unexpected ${command}`);
        });

        render(
            <LocalRelationshipsModal
                isOpen={true}
                onClose={() => {}}
                connectionId="conn-1"
                database="shop"
                schema="sales"
                tables={TABLES}
                relationships={[crossSchemaRel]}
            />,
        );

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.edit'}));

        // Change targetTable from legacy_customers -> customers
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.targetTable'}));
        fireEvent.click(screen.getByRole('option', {name: 'customers'}));

        // Pick targetColumn -> code
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.targetColumn'}));
        fireEvent.click(screen.getByRole('option', {name: 'code'}));

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.saveChanges'}));

        await waitFor(() =>
            expect(mocks.clientCall).toHaveBeenCalledWith('update_local_relationship', {
                connectionId: 'conn-1',
                id: 'rel-1',
                relationship: expect.objectContaining({
                    sourceSchema: 'sales',
                    sourceTable: 'orders',
                    targetSchema: 'sales',
                    targetTable: 'customers',
                    targetColumn: 'code',
                }),
            }),
        );
    });

    it('publishes only via platform route events when platform capabilities are present', async () => {
        const publishRouteEvent = vi.fn().mockResolvedValue(undefined);
        const windowListener = vi.fn();
        window.addEventListener('tabularis:local-relationships-changed', windowListener);

        mocks.clientCall.mockResolvedValue({relationships: []});
        try {
            render(
                <PlatformCapabilitiesContext.Provider
                    value={{publishRouteEvent} as unknown as PlatformCapabilities}
                >
                    <LocalRelationshipsModal
                        isOpen={true}
                        onClose={() => {}}
                        connectionId="conn-1"
                        database="shop"
                        schema="public"
                        tables={TABLES}
                        relationships={[EXISTING]}
                    />
                </PlatformCapabilitiesContext.Provider>,
            );

            fireEvent.click(screen.getByRole('button', {name: 'localRelationships.delete'}));
            await waitFor(() =>
                expect(publishRouteEvent).toHaveBeenCalledWith(
                    'tabularis:local-relationships-changed',
                    {connectionId: 'conn-1'},
                ),
            );
            expect(windowListener).not.toHaveBeenCalled();
        } finally {
            window.removeEventListener('tabularis:local-relationships-changed', windowListener);
        }
    });

    it('loads target columns from targetSchema instead of same-named table in active schema when editing', async () => {
        const crossSchemaRel: LocalRelationship = {
            ...EXISTING,
            sourceSchema: 'sales',
            targetSchema: 'core',
            targetTable: 'customers',
            targetColumn: 'core_id',
        };
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'get_columns') {
                return [
                    {
                        name: 'core_id',
                        data_type: 'int',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'email',
                        data_type: 'varchar',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (command === 'update_local_relationship') {
                return {
                    relationships: [{...crossSchemaRel, targetColumn: 'email'}],
                };
            }
            throw new Error(`unexpected ${command}`);
        });

        render(
            <LocalRelationshipsModal
                isOpen={true}
                onClose={() => {}}
                connectionId="conn-1"
                database="shop"
                schema="sales"
                tables={TABLES}
                relationships={[crossSchemaRel]}
            />,
        );

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.edit'}));

        await waitFor(() =>
            expect(mocks.clientCall).toHaveBeenCalledWith('get_columns', {
                connectionId: 'conn-1',
                tableName: 'customers',
                schema: 'core',
                database: 'shop',
            }),
        );

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.targetColumn'}));
        expect(await screen.findByRole('option', {name: 'email'})).toBeInTheDocument();
        expect(screen.queryByRole('option', {name: 'code'})).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('option', {name: 'email'}));
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.saveChanges'}));

        await waitFor(() =>
            expect(mocks.clientCall).toHaveBeenCalledWith('update_local_relationship', {
                connectionId: 'conn-1',
                id: 'rel-1',
                relationship: expect.objectContaining({
                    sourceSchema: 'sales',
                    targetSchema: 'core',
                    targetTable: 'customers',
                    targetColumn: 'email',
                }),
            }),
        );
    });

    it('ignores a delayed initial get_local_relationships response after a mutation succeeds', async () => {
        let resolveInitial!: (value: {relationships: LocalRelationship[]}) => void;
        const initialLoad = new Promise<{relationships: LocalRelationship[]}>((resolve) => {
            resolveInitial = resolve;
        });
        const createdRel: LocalRelationship = {
            ...EXISTING,
            id: 'rel-new',
            name: 'created_before_initial_load',
        };

        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'get_local_relationships') {
                return initialLoad;
            }
            if (command === 'create_local_relationship') {
                return {relationships: [createdRel]};
            }
            throw new Error(`unexpected ${command}`);
        });

        render(
            <LocalRelationshipsModal
                isOpen={true}
                onClose={() => {}}
                connectionId="conn-1"
                database="shop"
                schema="public"
                tables={TABLES}
            />,
        );

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.sourceTable'}));
        fireEvent.click(screen.getByRole('option', {name: 'orders'}));
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.sourceColumn'}));
        fireEvent.click(screen.getByRole('option', {name: 'customer_code'}));
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.targetTable'}));
        fireEvent.click(screen.getByRole('option', {name: 'customers'}));
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.targetColumn'}));
        fireEvent.click(screen.getByRole('option', {name: 'code'}));
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.add'}));

        expect(await screen.findByText('created_before_initial_load')).toBeInTheDocument();

        resolveInitial({relationships: []});
        await Promise.resolve();

        expect(screen.getByText('created_before_initial_load')).toBeInTheDocument();
    });

    it('loads source columns from sourceSchema instead of same-named table in active schema when editing', async () => {
        const crossSourceRel: LocalRelationship = {
            ...EXISTING,
            sourceSchema: 'billing',
            sourceTable: 'orders',
            sourceColumn: 'billing_id',
            targetSchema: 'sales',
            targetTable: 'customers',
            targetColumn: 'code',
        };
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'get_columns') {
                return [
                    {
                        name: 'billing_id',
                        data_type: 'int',
                        is_pk: true,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                    {
                        name: 'billing_ref',
                        data_type: 'varchar',
                        is_pk: false,
                        is_nullable: false,
                        is_auto_increment: false,
                    },
                ];
            }
            if (command === 'update_local_relationship') {
                return {
                    relationships: [{...crossSourceRel, sourceColumn: 'billing_ref'}],
                };
            }
            throw new Error(`unexpected ${command}`);
        });

        render(
            <LocalRelationshipsModal
                isOpen={true}
                onClose={() => {}}
                connectionId="conn-1"
                database="shop"
                schema="sales"
                tables={TABLES}
                relationships={[crossSourceRel]}
            />,
        );

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.edit'}));

        await waitFor(() =>
            expect(mocks.clientCall).toHaveBeenCalledWith('get_columns', {
                connectionId: 'conn-1',
                tableName: 'orders',
                schema: 'billing',
                database: 'shop',
            }),
        );

        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.sourceColumn'}));
        expect(await screen.findByRole('option', {name: 'billing_ref'})).toBeInTheDocument();
        expect(screen.queryByRole('option', {name: 'customer_code'})).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('option', {name: 'billing_ref'}));
        fireEvent.click(screen.getByRole('button', {name: 'localRelationships.saveChanges'}));

        await waitFor(() =>
            expect(mocks.clientCall).toHaveBeenCalledWith('update_local_relationship', {
                connectionId: 'conn-1',
                id: 'rel-1',
                relationship: expect.objectContaining({
                    sourceSchema: 'billing',
                    sourceTable: 'orders',
                    sourceColumn: 'billing_ref',
                    targetSchema: 'sales',
                }),
            }),
        );
    });
});
