import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import type {ComponentProps} from 'react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {OrderedDataGrid} from '@/components/ui/OrderedDataGrid';
import {serializePkKey} from '@/utils/dataGrid';

// Rows of a document database: the grid shows BSON types as plain text, and everything it hands
// out (row keys, JSON editors, duplicated rows, filters) keeps the types. The mocks follow
// DataGrid.joinEdit.test.tsx.

const mocks = vi.hoisted(() => ({openJson: vi.fn(), openRowEditor: vi.fn()}));

vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({activeSchema: null, connections: [], getConnectionData: vi.fn()}),
}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: vi.fn()})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/platform/secondaryWindowSessions', () => ({
    getJsonViewerSessionHost: () => ({open: mocks.openJson}),
}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: {language: 'en', changeLanguage: vi.fn()},
    }),
    initReactI18next: {type: '3rdParty', init: vi.fn()},
}));
vi.mock('@/components/ui/CellCodeEditor', () => ({
    CellCodeEditor: ({value, onChange}: {value: string; onChange: (value: string) => void}) => (
        <textarea
            aria-label="Expanded value"
            value={value}
            onChange={(event) => onChange(event.target.value)}
        />
    ),
}));
vi.mock('@/components/ui/CellDiffEditor', () => ({CellDiffEditor: () => null}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: {}})}));
vi.mock('@/hooks/useRightSidebar', () => ({
    useRightSidebar: () => ({
        isOpen: false,
        activePanel: null,
        rowEditorData: null,
        isPinned: false,
        openRowEditor: mocks.openRowEditor,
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

const ID = {$oid: '65f0c0ffee0123456789abc1'};
const REF = {$oid: '65f0c0ffee0123456789abc9'};
const META = {count: 1, ref: REF};
const COLUMNS = ['_id', 'name', 'meta'];
const ROW = [ID, 'Ana', META];
const PK = {_id: ID};

const metadata = (name: string, data_type: string, is_pk = false) => ({
    name,
    data_type,
    is_pk,
    is_nullable: !is_pk,
    is_auto_increment: false,
});
const METADATA = [
    metadata('_id', 'ObjectId', true),
    metadata('name', 'String'),
    metadata('meta', 'Object'),
];

function renderGrid(props: Partial<ComponentProps<typeof OrderedDataGrid>> = {}) {
    const handlers = {
        onPendingChange: vi.fn(),
        onPendingInsertionChange: vi.fn(),
        onDuplicateRow: vi.fn(),
        onFilterByValue: vi.fn(),
        onMarkForDeletion: vi.fn(),
    };
    const {container} = render(
        <OrderedDataGrid
            extendedJson
            columns={COLUMNS}
            data={[ROW]}
            tableName="people"
            pkColumns={['_id']}
            columnMetadata={METADATA}
            selectedRows={new Set()}
            onSelectionChange={vi.fn()}
            {...handlers}
            {...props}
        />,
    );
    const cell = (rowIndex: number, colIndex: number) =>
        container.querySelector<HTMLElement>(
            `td[data-row-index="${rowIndex}"][data-col-index="${colIndex}"]`,
        )!;
    const pickMenuItem = async (rowIndex: number, colIndex: number, label: string) => {
        fireEvent.contextMenu(cell(rowIndex, colIndex));
        fireEvent.click(await screen.findByText(label));
    };
    return {...handlers, cell, pickMenuItem};
}

beforeEach(() => vi.clearAllMocks());

describe('DataGrid with Extended JSON rows', () => {
    describe.each([
        ['normal', false],
        ['transposed', true],
    ])('%s layout', (_, transposed) => {
        it('shows ids as text and stages edits under the stored key', async () => {
            const {cell, onPendingChange} = renderGrid({transposed});
            expect(cell(0, 0)).toHaveTextContent(ID.$oid);
            expect(cell(0, 2)).not.toHaveTextContent('$oid');

            fireEvent.doubleClick(cell(0, 1));
            const input = cell(0, 1).querySelector('input, textarea')!;
            fireEvent.change(input, {target: {value: 'Eva'}});
            fireEvent.keyDown(input, {key: 'Enter'});
            await waitFor(() => expect(onPendingChange).toHaveBeenCalledWith(PK, 'name', 'Eva'));
        });

        it('finds a pending edit made under the stored key and shows it as text', () => {
            const {cell} = renderGrid({
                transposed,
                pendingChanges: {
                    [serializePkKey(PK)]: {pkOriginalValue: PK, changes: {name: REF}},
                },
            });
            expect(cell(0, 1)).toHaveTextContent(REF.$oid);
            expect(cell(0, 1)).not.toHaveTextContent('$oid');
        });

        it('gives the JSON editor the nested types and saves them', () => {
            const {cell, onPendingChange} = renderGrid({transposed});
            fireEvent.doubleClick(cell(0, 2));
            const [session, onSave] = mocks.openJson.mock.calls[0];
            expect(session).toMatchObject({value: META, originalValue: META});
            onSave({...META, count: 2});
            expect(onPendingChange).toHaveBeenCalledWith(PK, 'meta', {count: 2, ref: REF});
        });

        it('keeps the types of an edited nested value when it is opened again', () => {
            const edited = {count: 2, ref: REF};
            const {cell} = renderGrid({
                transposed,
                pendingChanges: {
                    [serializePkKey(PK)]: {pkOriginalValue: PK, changes: {meta: edited}},
                },
            });
            fireEvent.doubleClick(cell(0, 2));
            expect(mocks.openJson.mock.calls[0][0]).toMatchObject({
                value: edited,
                originalValue: META,
            });
        });

        it('keeps the nested types in the expanded cell editor', () => {
            const {cell} = renderGrid({transposed});
            fireEvent.click(cell(0, 2).querySelector('[aria-label="jsonCell.expand"]')!);
            const editor = screen.getByLabelText<HTMLTextAreaElement>('Expanded value');
            expect(JSON.parse(editor.value)).toEqual(META);
        });
    });

    it('duplicates a row with the types of its values', async () => {
        const {pickMenuItem, onDuplicateRow} = renderGrid();
        await pickMenuItem(0, 1, 'dataGrid.duplicateRow');
        expect(onDuplicateRow).toHaveBeenCalledWith({_id: ID, name: 'Ana', meta: META});
    });

    it('duplicates a new row with the types of its values', async () => {
        const data = {_id: null, name: 'Eva', meta: META};
        const {cell, pickMenuItem, onDuplicateRow} = renderGrid({
            pendingInsertions: {t1: {tempId: 't1', data, displayIndex: 1}},
        });
        expect(cell(1, 2)).not.toHaveTextContent('$oid');
        await pickMenuItem(1, 1, 'dataGrid.duplicateRow');
        expect(onDuplicateRow).toHaveBeenCalledWith(data);
    });

    it('filters by the stored value of the clicked cell', async () => {
        // Both ids read the same in the grid.
        const {cell, onFilterByValue} = renderGrid({data: [[ID.$oid, 'text id', null], ROW]});
        fireEvent.contextMenu(cell(1, 0));
        fireEvent.mouseEnter(await screen.findByText('dataGrid.filterByValue'));
        fireEvent.click(await screen.findByText('dataGrid.filterEquals'));
        expect(onFilterByValue).toHaveBeenCalledWith('_id', '=', ID.$oid, 'ObjectId', {
            storedValue: ID,
        });
    });

    it('opens the row editor with text ids and typed nested values', async () => {
        const {pickMenuItem} = renderGrid();
        await pickMenuItem(0, 1, 'contextMenu.openSidebar');
        const record = {_id: ID.$oid, name: 'Ana', meta: META};
        expect(mocks.openRowEditor).toHaveBeenCalledWith(
            expect.objectContaining({rowData: record, originalRowData: record}),
        );
    });

    it('keeps the stored values with the columns in another order', async () => {
        const {cell, pickMenuItem, onDuplicateRow, onPendingChange} = renderGrid({
            columnOrder: [2, 0, 1],
            onColumnOrderChange: vi.fn(),
        });
        fireEvent.doubleClick(cell(0, 0));
        mocks.openJson.mock.calls[0][1](null);
        expect(onPendingChange).toHaveBeenCalledWith(PK, 'meta', null);
        await pickMenuItem(0, 2, 'dataGrid.duplicateRow');
        expect(onDuplicateRow).toHaveBeenCalledWith({_id: ID, name: 'Ana', meta: META});
    });

    it('leaves the rows of other databases alone', () => {
        const {cell} = renderGrid({extendedJson: false});
        expect(cell(0, 2)).toHaveTextContent('$oid');
    });
});
