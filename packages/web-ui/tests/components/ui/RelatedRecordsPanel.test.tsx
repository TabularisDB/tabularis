import {render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {RelatedRecordsPanel} from '@/components/ui/RelatedRecordsPanel';
import type {NavigableForeignKey} from '@/utils/localRelationships';

const mocks = vi.hoisted(() => ({
    clientCall: vi.fn(),
    client: {} as {call: (...args: unknown[]) => unknown},
}));
mocks.client.call = (...args: unknown[]) => mocks.clientCall(...args);

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, opts?: unknown) =>
            typeof opts === 'object' && opts !== null && 'count' in opts
                ? `${key}:${(opts as {count: unknown}).count}`
                : key,
    }),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => mocks.client,
}));

vi.mock('@/components/ui/MiniResultGrid', () => ({
    MiniResultGrid: ({rows}: {rows: unknown[][]}) => (
        <div data-testid="mini-grid">rows:{rows.length}</div>
    ),
}));

describe('RelatedRecordsPanel', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    const fk = {
        name: 'fk_parent',
        column_name: 'parent_id',
        ref_table: 'parents',
        ref_column: 'id',
    };

    it.each([
        ['sales', 'public', 'sales.parents'],
        ['public', 'public', 'parents'],
        [undefined, 'public', 'parents'],
    ])(
        'labels the target table when referenced schema is %s and source schema is %s',
        (refSchema, schema, label) => {
            mocks.clientCall.mockResolvedValue({columns: [], rows: [], affected_rows: 0});
            render(
                <RelatedRecordsPanel
                    activeFkQuery={{fk: {...fk, ref_schema: refSchema}, value: 1}}
                    connectionId="conn"
                    schema={schema}
                    onClose={vi.fn()}
                    onNavigateToTab={vi.fn()}
                />,
            );

            expect(screen.getByTitle(label)).toHaveTextContent(label);
        },
    );

    describe('with local relationships', () => {
        const localFk: NavigableForeignKey = {
            name: 'local_orders_customer_code',
            column_name: 'customer_code',
            ref_table: 'customers',
            ref_column: 'code',
            isLocal: true,
            localRelationshipId: 'rel-1',
        };

        it('renders all matching rows and a duplicate-target banner when multiple target rows match', async () => {
            mocks.clientCall.mockResolvedValue({
                columns: ['id', 'code', 'name'],
                rows: [
                    [1, 'C-10', 'Acme'],
                    [2, 'C-10', 'Acme Duplicate'],
                ],
                affected_rows: 0,
            });

            render(
                <RelatedRecordsPanel
                    activeFkQuery={{fk: localFk, value: 'C-10', sourceColumnType: 'varchar'}}
                    connectionId="conn-1"
                    driver="postgres"
                    onClose={() => {}}
                    onNavigateToTab={() => {}}
                />,
            );

            await waitFor(() =>
                expect(screen.getByTestId('mini-grid')).toHaveTextContent('rows:2'),
            );
            expect(screen.getByText('dataGrid.localRelationshipBadge')).toBeInTheDocument();
            expect(
                screen.getByText('dataGrid.localRelationshipMultipleMatches:2'),
            ).toBeInTheDocument();
        });

        it('displays error state cleanly when target table or column is missing', async () => {
            mocks.clientCall.mockRejectedValue('column "code" does not exist');

            render(
                <RelatedRecordsPanel
                    activeFkQuery={{fk: localFk, value: 'C-10', sourceColumnType: 'varchar'}}
                    connectionId="conn-1"
                    driver="postgres"
                    onClose={() => {}}
                    onNavigateToTab={() => {}}
                />,
            );

            await waitFor(() =>
                expect(
                    screen.getByText('dataGrid.failedToLoadReferencedRecord'),
                ).toBeInTheDocument(),
            );
            expect(screen.getByText('column "code" does not exist')).toBeInTheDocument();
        });
    });
});
