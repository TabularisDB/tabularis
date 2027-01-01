import {render} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DataGrid} from '@/components/ui/DataGrid';
import {KeybindingsContext} from '@/contexts/KeybindingsContext';
import en from '@/i18n/locales/en.json';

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
        t: (key: string, options: Record<string, unknown> = {}) => {
            const text = key
                .split('.')
                .reduce<unknown>(
                    (node, part) => (node as Record<string, unknown> | undefined)?.[part],
                    en,
                );
            return typeof text === 'string'
                ? text.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(options[name]))
                : key;
        },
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

afterEach(() => {
    vi.restoreAllMocks();
});

const KEYBINDINGS = {
    shortcuts: [],
    matchesEvent: () => false,
    updateShortcut: vi.fn(),
    resetShortcut: vi.fn(),
    resetAll: vi.fn(),
    getShortcut: () => undefined,
};

function renderGrid(props: Partial<ComponentProps<typeof DataGrid>> = {}) {
    return render(
        <KeybindingsContext.Provider value={KEYBINDINGS as never}>
            <DataGrid columns={['id', 'id', 'id']} data={[]} readonly {...props} />
        </KeybindingsContext.Provider>,
    );
}

describe('DataGrid duplicate column names', () => {
    it('renders aligned headers and cells without duplicate React keys across 25 rows', () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const data = Array.from({length: 25}, (_, i) => [i + 1, i + 101, i + 201]);

        const {container} = renderGrid({
            columns: ['id', 'id', 'id'],
            data,
        });

        const headerCells = container.querySelectorAll('thead th');
        // Gutter column + 3 data columns
        expect(headerCells).toHaveLength(4);
        expect(headerCells[1]?.textContent).toContain('id');
        expect(headerCells[2]?.textContent).toContain('id');
        expect(headerCells[3]?.textContent).toContain('id');

        const firstRowCells = container.querySelectorAll('tr[data-row-index="0"] td');
        expect(firstRowCells).toHaveLength(4);
        expect(firstRowCells[1]?.textContent).toBe('1');
        expect(firstRowCells[2]?.textContent).toBe('101');
        expect(firstRowCells[3]?.textContent).toBe('201');

        const lastRowCells = container.querySelectorAll('tr[data-row-index="24"] td');
        expect(lastRowCells).toHaveLength(4);
        expect(lastRowCells[1]?.textContent).toBe('25');
        expect(lastRowCells[2]?.textContent).toBe('125');
        expect(lastRowCells[3]?.textContent).toBe('225');

        const duplicateKeyWarnings = errorSpy.mock.calls.filter((args) =>
            args.some((arg) => String(arg).includes('Encountered two children with the same key')),
        );
        expect(duplicateKeyWarnings).toHaveLength(0);
    });
});
