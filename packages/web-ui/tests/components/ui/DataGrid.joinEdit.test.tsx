import {render} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';

// The lock icons of a JOIN result (#690): a column that can't be edited shows
// a lock in its header with the reason as the tooltip, in both layouts. The
// mocks follow DataGrid.duplicateKeys.test.tsx.

vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeSchema: null, connections: [], getConnectionData: vi.fn()}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: vi.fn()})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: vi.fn()}),
}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: {language: 'en', changeLanguage: vi.fn()},
    }),
    initReactI18next: {type: '3rdParty', init: vi.fn()},
}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: {}})}));
vi.mock('@/hooks/useRightSidebar', () => ({
    useRightSidebar: () => ({
        isOpen: false,
        activePanel: null,
        rowEditorData: null,
        isPinned: false,
        openRowEditor: vi.fn(),
        updateRowEditorData: vi.fn(),
        close: vi.fn(),
        toggle: vi.fn(),
        setActivePanel: vi.fn(),
        togglePin: vi.fn(),
        onChangeRef: {current: null},
    }),
}));
vi.mock('@tauri-apps/api/event', () => ({listen: vi.fn().mockResolvedValue(vi.fn())}));
// JSDOM has no layout: render every row.
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => {
        const items = Array.from({length: count}, (_, index) => ({
            index,
            key: index,
            start: index * 35,
            end: (index + 1) * 35,
            size: 35,
        }));
        return {
            getVirtualItems: () => items,
            getTotalSize: () => count * 35,
            scrollToIndex: vi.fn(),
            scrollToOffset: vi.fn(),
        };
    },
}));
vi.stubGlobal(
    'ResizeObserver',
    class {
        observe() {}
        unobserve() {}
        disconnect() {}
    },
);

// SELECT o.id, o.total, c.id, c.name FROM orders o LEFT JOIN customers c ...
// The repeated "id" column is labelled "id (2)".
const COLUMNS = ['id', 'total', 'id (2)', 'name'];
const ROWS = [
    [1, '10.50', 7, 'Ann'],
    [2, '20.00', null, null],
];
const LOCKS = new Map([
    ['id', 'Primary key of "orders"'],
    ['id (2)', 'Primary key of "customers"'],
]);

function renderJoinGrid(props: Partial<ComponentProps<typeof DataGrid>> = {}) {
    const view = render(
        <DataGrid
            columns={COLUMNS}
            data={ROWS}
            columnLocks={LOCKS}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            {...props}
        />,
    );
    const header = (colIndex: number) =>
        view.container.querySelector<HTMLElement>(`th[data-col-index="${colIndex}"]`)!;
    return {...view, header};
}

describe('DataGrid column locks of a join result (#690)', () => {
    it('shows a lock icon with the reason on locked columns only', () => {
        const {header} = renderJoinGrid();

        expect(header(0).querySelector('[role="img"]')).toHaveAttribute(
            'title',
            'Primary key of "orders"',
        );
        expect(header(0).querySelector('[role="img"]')).toHaveAttribute(
            'aria-label',
            'Primary key of "orders"',
        );
        expect(header(2).querySelector('[role="img"]')).toHaveAttribute(
            'title',
            'Primary key of "customers"',
        );
        expect(header(1).querySelector('[role="img"]')).toBeNull();
        expect(header(3).querySelector('[role="img"]')).toBeNull();
    });

    it('shows the lock icons in the transposed layout too', () => {
        const {container} = renderJoinGrid({transposed: true});

        const titles = [...container.querySelectorAll('[role="img"][title]')].map((icon) =>
            icon.getAttribute('title'),
        );
        expect(titles).toEqual(['Primary key of "orders"', 'Primary key of "customers"']);
    });

    it('shows no lock without column locks', () => {
        const {container} = renderJoinGrid({columnLocks: undefined});

        expect(container.querySelector('[role="img"]')).toBeNull();
    });
});
