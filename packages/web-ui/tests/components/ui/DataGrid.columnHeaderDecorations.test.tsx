import {render, screen} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import type {DecorationResult} from '@/types/pluginDecorations';
import type {TableColumn} from '@/types/schema';

const {useColumnDecorationsMock} = vi.hoisted(() => ({
    useColumnDecorationsMock: vi.fn<() => ReadonlyMap<string, DecorationResult>>(() => new Map()),
}));

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('@/hooks/useColumnDecorations', () => ({
    useColumnDecorations: useColumnDecorationsMock,
}));

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeSchema: 'shop',
        activeDriver: 'mysql',
        connections: [],
        getConnectionData: () => ({driver: 'mysql'}),
    }),
}));

vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: vi.fn()}),
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => ({call: vi.fn()}),
}));

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({
        writeClipboardHtml: vi.fn(),
        downloadFile: vi.fn(),
        readClipboard: vi.fn(),
    }),
}));

vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));

vi.mock('@/hooks/useToast', () => ({
    useToast: () => ({showToast: vi.fn()}),
}));

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: {language: 'en', changeLanguage: vi.fn()},
    }),
    initReactI18next: {type: '3rdParty', init: vi.fn()},
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {}}),
}));

vi.mock('@/hooks/useRightSidebar', () => ({
    useRightSidebar: () => ({
        isOpen: false,
        activePanel: null,
        rowEditorData: null,
        openRowEditor: vi.fn(),
        closeSidebar: vi.fn(),
    }),
}));

vi.mock('@/hooks/useProductionGuard', () => ({
    useProductionGuard: () => ({guardWrite: async (fn: () => Promise<void>) => fn()}),
}));

const sampleColumns: TableColumn[] = [
    {
        name: 'status',
        data_type: 'tinyint',
        is_pk: false,
        is_nullable: false,
        is_auto_increment: false,
        comment: 'Order status',
    },
    {
        name: 'amount',
        data_type: 'decimal',
        is_pk: false,
        is_nullable: false,
        is_auto_increment: false,
        comment: null,
    },
];

describe('DataGrid column header decorations', () => {
    beforeEach(() => {
        useColumnDecorationsMock.mockReset();
        useColumnDecorationsMock.mockReturnValue(new Map());
    });

    it('renders no decoration elements when no decoration plugin is active', () => {
        render(
            <DataGrid
                columns={['status', 'amount']}
                data={[[1, 99]]}
                tableName="orders"
                connectionId="conn-1"
                columnMetadata={sampleColumns}
            />,
        );

        expect(screen.queryByTestId('column-header-decoration-secondary')).toBeNull();
        expect(screen.queryByTestId('column-header-decoration-badge')).toBeNull();
        expect(screen.queryByTestId('column-header-decoration-tooltip')).toBeNull();
    });

    it('renders secondary line, badge, and deduplicated tooltip from data-grid.column-header.decoration', () => {
        useColumnDecorationsMock.mockReturnValue(
            new Map<string, DecorationResult>([
                [
                    'status',
                    {
                        secondaryText: 'Order status',
                        badge: 'ENUM',
                        // Matches column.comment -> should not be duplicated in tooltip
                        tooltip: 'Order status',
                    },
                ],
                [
                    'amount',
                    {
                        secondaryText: 'Total USD',
                        tooltip: 'Net amount before tax',
                    },
                ],
            ]),
        );

        render(
            <DataGrid
                columns={['status', 'amount']}
                data={[[1, 99]]}
                tableName="orders"
                connectionId="conn-1"
                columnMetadata={sampleColumns}
            />,
        );

        const secondaries = screen.getAllByTestId('column-header-decoration-secondary');
        expect(secondaries.map((el) => el.textContent)).toEqual(['Order status', 'Total USD']);
        expect(screen.getByTestId('column-header-decoration-badge')).toHaveTextContent('ENUM');

        const decorationTooltips = screen.getAllByTestId('column-header-decoration-tooltip');
        expect(decorationTooltips).toHaveLength(1);
        expect(decorationTooltips[0]).toHaveTextContent('Net amount before tax');

        // Verify the full tooltip content preserves the original column comment once for `status`.
        const headerTooltips = screen.getAllByRole('tooltip', {hidden: true});
        const statusTooltip = headerTooltips.find((el) => el.textContent?.includes('status:'));
        expect(statusTooltip).toBeDefined();
        expect(statusTooltip?.textContent?.match(/Order status/g)).toHaveLength(1);
        const amountTooltip = headerTooltips.find((el) => el.textContent?.includes('amount:'));
        expect(amountTooltip).toBeDefined();
        expect(amountTooltip).toHaveTextContent('Net amount before tax');
    });

    it('renders single-line decorations associated with the correct logical column in transposed layout', () => {
        useColumnDecorationsMock.mockReturnValue(
            new Map<string, DecorationResult>([
                [
                    'status',
                    {
                        secondaryText: 'Order status',
                        badge: 'ENUM',
                        tooltip: 'Order status',
                    },
                ],
                [
                    'amount',
                    {
                        secondaryText: 'Total USD',
                        tooltip: 'Net amount before tax',
                    },
                ],
            ]),
        );

        render(
            <DataGrid
                columns={['status', 'amount']}
                data={[[1, 99]]}
                tableName="orders"
                connectionId="conn-1"
                columnMetadata={sampleColumns}
                transposed={true}
            />,
        );

        const secondaries = screen.getAllByTestId('column-header-decoration-secondary');
        expect(secondaries.map((el) => el.textContent)).toEqual(['Order status', 'Total USD']);
        for (const secondary of secondaries) {
            expect(secondary.parentElement?.className).not.toContain('flex-col');
        }

        const badge = screen.getByTestId('column-header-decoration-badge');
        expect(badge).toHaveTextContent('ENUM');
        expect(badge.closest('tr')?.textContent).toContain('status');
        expect(badge.closest('tr')?.textContent).toContain('Order status');

        const headerTooltips = screen.getAllByRole('tooltip', {hidden: true});
        const statusTooltip = headerTooltips.find((el) => el.textContent?.includes('status:'));
        expect(statusTooltip?.closest('tr')?.textContent).toContain('status');
        expect(statusTooltip?.textContent?.match(/Order status/g)).toHaveLength(1);

        const amountTooltip = headerTooltips.find((el) => el.textContent?.includes('amount:'));
        expect(amountTooltip?.closest('tr')?.textContent).toContain('amount');
        expect(amountTooltip).toHaveTextContent('Net amount before tax');
    });
});
