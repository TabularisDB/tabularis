import {fireEvent, render, screen} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {describe, it, expect, vi} from 'vitest';
import {SidebarColumnItem} from '@/components/layout/sidebar/SidebarColumnItem';
import type {TableColumn} from '@/types/schema';

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({}),
}));

vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: vi.fn()}),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({call: vi.fn()}),
}));

// The panel itself has its own tests; here only whether and how it opens.
vi.mock('@/components/modals/ColumnUsageModal', () => ({
    ColumnUsageModal: (props: {
        table: string;
        column: string;
        schema?: string;
        database?: string;
    }) => (
        <div data-testid="column-usage">
            {[props.database, props.schema, props.table, props.column].join('/')}
        </div>
    ),
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
    }),
}));

const baseColumn: TableColumn = {
    name: 'name',
    data_type: 'varchar',
    is_pk: false,
    is_nullable: true,
    is_auto_increment: false,
};

const renderColumn = (column: Partial<TableColumn>) =>
    render(
        <SidebarColumnItem
            column={{...baseColumn, ...column}}
            tableName="users"
            connectionId="conn-1"
            driver="mysql"
            onRefresh={vi.fn()}
            onEdit={vi.fn()}
        />,
    );

describe('SidebarColumnItem', () => {
    it('shows the full column type when the driver reports one', () => {
        renderColumn({data_type: 'varchar', full_type: 'varchar(255)'});

        expect(screen.getByText('varchar(255)')).toBeInTheDocument();
        expect(screen.queryByText('varchar')).not.toBeInTheDocument();
    });

    it('puts the full type in a tooltip so a truncated type stays readable', () => {
        renderColumn({
            name: 'created_at',
            data_type: 'timestamp with time zone',
            full_type: 'timestamp(3) with time zone',
        });

        const type = screen.getByText('timestamp(3) with time zone');
        expect(type).toHaveAttribute('title', 'timestamp(3) with time zone');
        expect(type).toHaveClass('truncate');
    });

    it('appends the reported length or precision for drivers without a full type', () => {
        renderColumn({
            name: 'price',
            data_type: 'numeric',
            numeric_precision: 10,
            numeric_scale: 2,
        });

        expect(screen.getByText('numeric(10,2)')).toBeInTheDocument();
    });

    it('falls back to data_type for plain types', () => {
        renderColumn({name: 'bio', data_type: 'text'});

        expect(screen.getByText('text')).toBeInTheDocument();
    });

    describe('context menu', () => {
        const openMenu = (props: Partial<ComponentProps<typeof SidebarColumnItem>> = {}) => {
            render(
                <SidebarColumnItem
                    column={{...baseColumn, name: 'customer_id'}}
                    tableName="orders"
                    connectionId="conn-1"
                    driver="postgres"
                    schema="public"
                    database="shop"
                    onRefresh={vi.fn()}
                    onEdit={vi.fn()}
                    {...props}
                />,
            );
            fireEvent.contextMenu(screen.getByText('customer_id'));
        };

        it('offers Show Usage next to Modify and Delete on a manageable column', () => {
            openMenu();
            expect(screen.getByText('sidebar.modifyColumn')).toBeInTheDocument();
            expect(screen.getByText('sidebar.showColumnUsage')).toBeInTheDocument();
            expect(screen.getByText('sidebar.deleteColumn')).toBeInTheDocument();
        });

        it('opens for a column that cannot be managed, with Show Usage only', () => {
            openMenu({canManage: false});
            expect(screen.getByText('sidebar.showColumnUsage')).toBeInTheDocument();
            expect(screen.getByText('sidebar.copyName')).toBeInTheDocument();
            expect(screen.queryByText('sidebar.modifyColumn')).toBeNull();
            expect(screen.queryByText('sidebar.deleteColumn')).toBeNull();
        });

        it('opens the usage panel for this column, table, schema and database', () => {
            openMenu({canManage: false});
            expect(screen.queryByTestId('column-usage')).toBeNull();
            fireEvent.click(screen.getByText('sidebar.showColumnUsage'));
            expect(screen.getByTestId('column-usage')).toHaveTextContent(
                'shop/public/orders/customer_id',
            );
            expect(screen.queryByText('sidebar.copyName')).toBeNull();
        });

        it('has no menu on a view column', () => {
            openMenu({isView: true});
            expect(screen.queryByText('sidebar.showColumnUsage')).toBeNull();
        });
    });

    describe('plugin decorations', () => {
        it('renders secondary text, badge, and tooltip when decorated', () => {
            const {container} = render(
                <SidebarColumnItem
                    column={{...baseColumn, name: 'status', comment: 'DB comment'}}
                    tableName="orders"
                    connectionId="conn-1"
                    driver="mysql"
                    onRefresh={vi.fn()}
                    onEdit={vi.fn()}
                    decoration={{
                        secondaryText: 'Order status code',
                        badge: 'ENUM',
                        tooltip: 'Plugin tooltip',
                    }}
                />,
            );

            expect(screen.getByTestId('column-decoration-secondary')).toHaveTextContent(
                'Order status code',
            );
            expect(screen.getByTestId('column-decoration-badge')).toHaveTextContent('ENUM');
            expect(container.querySelector('[title="Plugin tooltip"]')).not.toBeNull();
        });

        it('renders no decoration elements when undecorated', () => {
            renderColumn({name: 'status'});
            expect(screen.queryByTestId('column-decoration-secondary')).toBeNull();
            expect(screen.queryByTestId('column-decoration-badge')).toBeNull();
        });
    });
});
