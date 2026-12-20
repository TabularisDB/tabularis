import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {useState} from 'react';
import {DataGrid} from '@/components/ui/DataGrid';
import {OrderedDataGrid} from '@/components/ui/OrderedDataGrid';
import type {ColumnOrder} from '@/utils/columnOrder';
import {RightSidebar} from '@/components/layout/RightSidebar';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import {PluginSlotContext, type PluginSlotRegistryType} from '@/contexts/PluginSlotContext';
import {serializePkKey, USE_DEFAULT_SENTINEL} from '@/utils/dataGrid';
import type {SlotComponentProps} from '@/types/pluginSlots';

const {platform} = vi.hoisted(() => ({
    platform: {
        writeClipboardText: vi.fn().mockResolvedValue(undefined),
        chooseBlob: vi.fn(),
        previewBlobReference: vi.fn(),
        fetchBlobReference: vi.fn(),
        downloadFile: vi.fn().mockResolvedValue(undefined),
        fetchDatabaseBlob: vi.fn().mockResolvedValue({
            contents: new Uint8Array([0, 255]),
            mimeType: 'application/octet-stream',
        }),
    },
}));
vi.mock('lucide-react', async (importOriginal) => await importOriginal());
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => platform}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeSchema: null,
        connections: [],
        getConnectionData: () => undefined,
        connectionDataMap: {},
    }),
}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: {}})}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: vi.fn()})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call: vi.fn()})}));

const metadata = (name: string, data_type: string, is_pk = false) => ({
    name,
    data_type,
    is_pk,
    is_nullable: !is_pk,
    is_auto_increment: false,
});
const viewport = (narrow: boolean, coarse: boolean, width: number) => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(width);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width);
    const narrowViewport = Object.assign(new EventTarget(), {matches: narrow});
    const coarsePointer = Object.assign(new EventTarget(), {matches: coarse});
    const unmatched = Object.assign(new EventTarget(), {matches: false});
    vi.stubGlobal('matchMedia', (media: string) => {
        if (media === '(max-width: 640px)') return narrowViewport;
        if (media === '(pointer: coarse)') return coarsePointer;
        return unmatched;
    });
    return (nextNarrow: boolean) => {
        act(() => {
            narrowViewport.matches = nextNarrow;
            narrowViewport.dispatchEvent(new Event('change'));
        });
    };
};
const ptr = {pointerType: 'touch', pointerId: 3, clientX: 90, clientY: 40};
function tap(el: Element) {
    fireEvent.pointerDown(el, ptr);
    fireEvent.pointerUp(el, ptr);
    fireEvent.click(el, {detail: 1});
}
const cell = (host: HTMLElement, record: number, field: number) => {
    const el = host.querySelector(`td[data-row-index="${record}"][data-col-index="${field}"]`);
    expect(el).not.toBeNull();
    return el!;
};
const rowProps = {
    connectionId: 'people-db',
    tableName: 'people',
    pkColumns: ['id'],
    columns: ['id', 'name', 'comment'],
    columnMetadata: [
        metadata('id', 'integer', true),
        metadata('name', 'text'),
        metadata('comment', 'text'),
    ],
    defaultValueColumns: ['name'],
    nullableColumns: ['comment'],
};

const rowEditorSlots = [
    'row-editor-sidebar.header.actions',
    'row-editor-sidebar.field.after',
] as const;
const RowSlot = ({context}: SlotComponentProps) => (
    <span data-testid="row-slot" data-column={context.columnName}>
        {JSON.stringify(context.rowData)}
    </span>
);
const rowSlotRegistry = () => {
    const contributions = rowEditorSlots.map((slot) => ({
        slot,
        pluginId: 'test',
        component: RowSlot,
    }));
    return {
        contributions,
        register: vi.fn(),
        registerAll: vi.fn(),
        getSlotContributions: vi.fn<PluginSlotRegistryType['getSlotContributions']>((name) =>
            contributions.filter(({slot}) => slot === name),
        ),
    };
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('DataGrid touch interactions and row editor', () => {
    it('returns focus from the compact actions sheet to its trigger on Escape', () => {
        viewport(true, true, 360);
        const outerKeyDown = vi.fn();
        const {container} = render(
            <div onKeyDown={outerKeyDown} role="presentation">
                <DataGrid {...rowProps} data={[[7, 'Before', 'comment']]} />
            </div>,
            {wrapper: RightSidebarProvider},
        );
        tap(cell(container, 0, 1));
        const actions = screen.getByRole('button', {name: 'dataGrid.touch.actions'});
        actions.focus();
        fireEvent.click(actions);

        const menuItem = screen.getByRole('button', {name: 'contextMenu.openSidebar'});
        const sheet = menuItem.closest<HTMLElement>('[tabindex="-1"]')!;
        expect(document.body).toBe(sheet.parentElement);
        expect(sheet).toHaveFocus();
        fireEvent.keyDown(sheet, {key: 'Escape'});
        expect(sheet).not.toBeInTheDocument();
        expect(actions).toHaveFocus();
        expect(outerKeyDown).not.toHaveBeenCalled();
    });

    it('leaves focus in the editor opened from the compact actions sheet', async () => {
        viewport(true, true, 360);
        const {container} = render(
            <RightSidebarProvider>
                <DataGrid {...rowProps} data={[[7, 'Before', 'comment']]} />
                <RightSidebar />
            </RightSidebarProvider>,
        );
        tap(cell(container, 0, 1));
        const actions = screen.getByRole('button', {name: 'dataGrid.touch.actions'});
        actions.focus();
        fireEvent.click(actions);
        const menuItem = screen.getByRole('button', {name: 'contextMenu.openSidebar'});
        menuItem.focus();
        fireEvent.click(menuItem);

        const panel = await screen.findByRole('complementary');
        expect(await within(panel).findByDisplayValue('Before')).toBeVisible();
        expect(panel).toContainElement(document.activeElement as HTMLElement);
        expect(menuItem).not.toBeInTheDocument();
        fireEvent.keyDown(panel, {key: 'Escape'});
        expect(panel).not.toBeInTheDocument();
        expect(actions).toHaveFocus();
    });

    it.each(['Escape', 'Cancel', 'external focus'])(
        'restores focus after the keyboard Edit cell trigger unmounts (%s)',
        async (closeWith) => {
            viewport(true, true, 360);
            const focusOutside = closeWith === 'external focus';
            let runDelayedFocus: (() => void) | undefined;
            if (focusOutside) {
                // Control only the field-focus timer; leave the lazy panel and user events on real timers.
                const schedule = globalThis.setTimeout;
                vi.spyOn(globalThis, 'setTimeout').mockImplementation(
                    (callback, delay, ...args) => {
                        if (delay !== 150) return schedule(callback, delay, ...args);
                        runDelayedFocus = () => callback(...args);
                        return schedule(() => {}, delay);
                    },
                );
            }
            const user = userEvent.setup();
            const {container} = render(
                <RightSidebarProvider>
                    <input aria-label="Outside the grid" />
                    <DataGrid
                        {...rowProps}
                        data={[[7, 'Before', 'comment']]}
                        onPendingChange={vi.fn()}
                    />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            tap(cell(container, 0, 1));
            const grid = cell(container, 0, 1).closest<HTMLElement>('[tabindex="0"]')!;
            const opener = screen.getByRole('button', {name: 'dataGrid.touch.editCell'});
            opener.focus();
            await user.keyboard('{Enter}');
            const panel = await screen.findByRole('complementary');
            expect(await within(panel).findByDisplayValue('Before')).toBeVisible();
            expect(opener).not.toBeInTheDocument();
            const outside = screen.getByRole('textbox', {name: 'Outside the grid'});
            if (closeWith === 'Cancel') {
                await user.click(within(panel).getByRole('button', {name: 'rowEditor.cancel'}));
            } else {
                if (focusOutside) {
                    outside.focus();
                    expect(runDelayedFocus).toBeDefined();
                    act(() => runDelayedFocus?.());
                    expect.soft(outside).toHaveFocus();
                }
                await user.keyboard('{Escape}');
            }
            expect(panel).not.toBeInTheDocument();
            if (focusOutside) {
                expect(outside).toHaveFocus();
            } else {
                expect([
                    grid,
                    screen.getByRole('button', {name: 'dataGrid.touch.actions'}),
                ]).toContain(document.activeElement);
            }
        },
    );

    it.each([false, true])(
        'stages a compact touch edit in the frozen prefix (transposed=%s)',
        async (transposed) => {
            viewport(true, true, 600);
            const stage = vi.fn();
            const {container} = render(
                <RightSidebarProvider>
                    <DataGrid
                        {...rowProps}
                        data={[[7, 'Before', 'comment']]}
                        onPendingChange={stage}
                        transposed={transposed}
                    />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            const header = container.querySelector('th[data-col-index="1"]')!;
            fireEvent.contextMenu(header);
            fireEvent.click(
                screen.getByText(
                    transposed ? 'dataGrid.freezeThroughRow' : 'dataGrid.freezeThroughColumn',
                ),
            );
            const axis = transposed ? 'top' : 'left';
            expect(cell(container, 0, 0).style[axis]).not.toBe('');
            const target = cell(container, 0, 1);
            expect(target.style[axis]).not.toBe('');
            expect(cell(container, 0, 2).style[axis]).toBe('');

            tap(target);
            tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
            const field = await screen.findByDisplayValue('Before');
            fireEvent.change(field, {target: {value: 'After'}});
            expect(stage).not.toHaveBeenCalled();
            tap(screen.getByRole('button', {name: 'rowEditor.stageChanges'}));
            expect(stage.mock.calls).toEqual([[{id: 7}, 'name', 'After']]);
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
            expect(cell(container, 0, 1).style[axis]).not.toBe('');
        },
    );

    it.each([false, true])(
        'edits the moved field by name after a header drag (transposed=%s)',
        async (transposed) => {
            viewport(true, true, 360);
            const user = userEvent.setup();
            const stage = vi.fn();
            const data = [
                [7, 'Alice', 'First comment'],
                [8, 'Bob', 'Second comment'],
            ];
            function GridWithOrder() {
                const [order, setOrder] = useState<ColumnOrder>([0, 1, 2]);
                return (
                    <RightSidebarProvider>
                        <OrderedDataGrid
                            {...rowProps}
                            data={data}
                            transposed={transposed}
                            columnOrder={order}
                            onColumnOrderChange={setOrder}
                            onPendingChange={stage}
                        />
                        <RightSidebar />
                    </RightSidebarProvider>
                );
            }
            const {container} = render(<GridWithOrder />);
            const header = (index: number) =>
                container.querySelector<HTMLTableCellElement>(`th[data-col-index="${index}"]`)!;
            const source = header(1);
            const target = header(0);
            expect(source).toHaveTextContent('name');
            expect(source).toHaveAttribute('draggable', 'true');
            if (transposed) expect(source).toHaveStyle({width: '144px'});

            // Move name ahead of id, so the displayed index of the PK also changes.
            const dataTransfer = {setData: vi.fn(), effectAllowed: '', dropEffect: ''};
            fireEvent.dragStart(source, {dataTransfer});
            fireEvent.dragOver(target, {dataTransfer});
            fireEvent.drop(target, {dataTransfer});
            fireEvent.dragEnd(source, {dataTransfer});
            expect(header(0)).toHaveTextContent('name');
            expect(header(1)).toHaveTextContent('id');
            if (transposed) expect(header(0)).toHaveStyle({width: '144px'});

            const movedCell = cell(container, 1, 0);
            expect(movedCell).toHaveTextContent('Bob');
            tap(movedCell);
            tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
            let panel = await screen.findByRole('complementary');
            const focusedField = await within(panel).findByDisplayValue('Bob');
            await waitFor(() => expect(focusedField).toHaveFocus());
            fireEvent.change(focusedField, {target: {value: 'Robert'}});
            expect(stage).not.toHaveBeenCalled();
            tap(within(panel).getByRole('button', {name: 'rowEditor.stageChanges'}));
            expect(stage.mock.calls).toEqual([[{id: 8}, 'name', 'Robert']]);
            expect(panel).not.toBeInTheDocument();

            tap(cell(container, 0, 0));
            tap(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
            const openEditor = screen.getByRole('button', {name: 'contextMenu.openSidebar'});
            const sheet = openEditor.closest<HTMLElement>('[tabindex="-1"]')!;
            await user.click(within(sheet).getByRole('button', {name: 'dataGrid.copyCell'}));
            expect(await navigator.clipboard.readText()).toBe('Alice');
            expect(sheet).not.toBeInTheDocument();
            tap(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
            tap(screen.getByRole('button', {name: 'contextMenu.openSidebar'}));
            panel = await screen.findByRole('complementary');
            const reopenedField = await within(panel).findByDisplayValue('Alice');
            fireEvent.change(reopenedField, {target: {value: 'Discard this draft'}});
            tap(within(panel).getByRole('button', {name: 'rowEditor.cancel'}));
            expect(panel).not.toBeInTheDocument();
            expect(stage.mock.calls).toEqual([[{id: 8}, 'name', 'Robert']]);
            expect(cell(container, 0, 0)).toHaveTextContent('Alice');
        },
    );

    it.each(['moved', 'removed'])(
        'dismisses compact actions before they can target a replacement row (%s)',
        (refresh) => {
            viewport(true, true, 360);
            const mark = vi.fn();
            const a = [7, 'Alpha', 'comment'];
            const b = [8, 'Beta', 'comment'];
            const view = (data: unknown[][]) => (
                <DataGrid {...rowProps} data={data} onMarkForDeletion={mark} />
            );
            const {container, rerender} = render(view([a, b]), {wrapper: RightSidebarProvider});
            tap(cell(container, 0, 1));
            const actions = screen.getByRole('button', {name: 'dataGrid.touch.actions'});
            fireEvent.click(actions);
            const menu = screen.getByRole('button', {name: 'dataGrid.deleteRow'});
            rerender(view(refresh === 'moved' ? [b, a] : [b]));
            expect(cell(container, 0, 1)).toHaveTextContent('Beta');
            fireEvent.click(menu);
            expect(mark).not.toHaveBeenCalled();
            expect(menu).not.toBeInTheDocument();
            expect(actions).toHaveAttribute('aria-expanded', 'false');
        },
    );

    // Distinct BLOB keys can have the same length and the same 10 KiB wire preview.
    const blobKeyPreview = `BLOB:10241:application/octet-stream:${btoa('\0'.repeat(10_240))}`;
    it.each([
        {
            scenario: 'a composite key value is missing',
            pkColumns: ['id', 'comment'],
            before: [
                [7, 'Alpha'],
                [7, 'Beta'],
            ],
            after: [
                [7, 'Beta'],
                [7, 'Alpha'],
            ],
        },
        {
            scenario: 'the opening result has a duplicate key',
            pkColumns: ['id'],
            before: [
                [7, 'Alpha', 'a'],
                [7, 'Beta', 'b'],
            ],
            after: [
                [7, 'Beta', 'b'],
                [8, 'Other', 'c'],
            ],
        },
        {
            scenario: 'the refreshed result has a duplicate key',
            pkColumns: ['id'],
            before: [
                [7, 'Alpha', 'a'],
                [8, 'Other', 'c'],
            ],
            after: [
                [7, 'Beta', 'b'],
                [7, 'Alpha', 'a'],
            ],
        },
        {
            scenario: 'the numeric wire values have lost integer precision',
            pkColumns: ['id'],
            before: [[Number('9007199254740992'), 'Alpha', 'a']],
            after: [[Number('9007199254740993'), 'Beta', 'b']],
        },
        {
            scenario: 'different unsupported key values stringify identically',
            pkColumns: ['id'],
            before: [[{id: 7, type: undefined}, 'Alpha', 'a']],
            after: [[{id: 7}, 'Beta', 'b']],
        },
        {
            scenario: 'different binary keys have the same wire preview',
            pkColumns: ['id'],
            type: 'bytea',
            before: [[blobKeyPreview, 'Alpha', 'a']],
            after: [[blobKeyPreview, 'Beta', 'b']],
        },
        {
            scenario: 'the declared key type is unknown',
            pkColumns: ['id'],
            type: 'custom_key',
            before: [['7', 'Alpha', 'a']],
            after: [['7', 'Beta', 'b']],
        },
        {
            scenario: 'only a subset of the declared primary key is used',
            pkColumns: ['id'],
            schemaKeys: ['id', 'comment'],
            before: [[7, 'Alpha', 'a']],
            after: [[7, 'Beta', 'b']],
        },
    ])(
        'dismisses compact actions when $scenario',
        ({before, after, pkColumns, type, schemaKeys}) => {
            viewport(true, true, 360);
            const duplicate = vi.fn();
            const columnMetadata = rowProps.columnMetadata.map((column) => ({
                ...column,
                is_pk: (schemaKeys ?? pkColumns).includes(column.name),
                data_type: column.name === 'id' ? (type ?? column.data_type) : column.data_type,
            }));
            const view = (data: unknown[][]) => (
                <DataGrid
                    {...rowProps}
                    data={data}
                    pkColumns={pkColumns}
                    columnMetadata={columnMetadata}
                    onDuplicateRow={duplicate}
                />
            );
            const {container, rerender} = render(view(before), {wrapper: RightSidebarProvider});
            tap(cell(container, 0, 1));
            fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
            const copy = screen.getByRole('button', {name: 'dataGrid.duplicateRow'});
            expect(copy).toBeVisible();

            rerender(view(after));
            expect(cell(container, 0, 1)).toHaveTextContent('Beta');
            fireEvent.click(copy);
            expect(duplicate.mock.calls.map(([row]) => row.name)).toEqual([]);
            expect(copy).not.toBeInTheDocument();
        },
    );

    it.each([
        {transposed: false, pkColumns: ['id']},
        {transposed: true, pkColumns: ['id']},
        {transposed: false, pkColumns: ['id', 'comment']},
        {transposed: true, pkColumns: ['id', 'comment']},
    ])(
        'dismisses compact actions for a fresh row with the same $pkColumns key (transposed=$transposed)',
        ({transposed, pkColumns}) => {
            viewport(true, true, 360);
            const duplicate = vi.fn();
            const view = (data: unknown[][]) => (
                <DataGrid
                    {...rowProps}
                    data={data}
                    pkColumns={pkColumns}
                    transposed={transposed}
                    columnMetadata={rowProps.columnMetadata.map((column) => ({
                        ...column,
                        is_pk: pkColumns.includes(column.name),
                    }))}
                    onDuplicateRow={duplicate}
                />
            );
            const {container, rerender} = render(view([[7, 'Before', 'comment']]), {
                wrapper: RightSidebarProvider,
            });
            tap(cell(container, 0, 1));
            const actions = screen.getByRole('button', {name: 'dataGrid.touch.actions'});
            fireEvent.click(actions);
            const duplicateAction = {name: 'dataGrid.duplicateRow'};
            expect(screen.getByRole('button', duplicateAction)).toBeVisible();

            rerender(view([[7, 'Updated', 'comment']]));
            expect(cell(container, 0, 1)).toHaveTextContent('Updated');
            const staleDuplicate = screen.queryByRole('button', duplicateAction);
            if (staleDuplicate) fireEvent.click(staleDuplicate);
            expect(duplicate.mock.calls.map(([row]) => row.name)).toEqual([]);
            expect(staleDuplicate).toBeNull();
            expect(actions).toHaveAttribute('aria-expanded', 'false');
        },
    );

    it('keeps compact actions on an unchanged row reference with an incomplete key', () => {
        viewport(true, true, 360);
        const duplicate = vi.fn();
        const alpha = [null, 'Alpha', 'a'];
        const view = (data: unknown[][]) => (
            <DataGrid {...rowProps} data={data} onDuplicateRow={duplicate} />
        );
        const {container, rerender} = render(view([alpha, [null, 'Beta', 'b']]), {
            wrapper: RightSidebarProvider,
        });
        tap(cell(container, 0, 1));
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));

        rerender(view([alpha, [null, 'Updated', 'b']]));
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.duplicateRow'}));
        expect(duplicate).toHaveBeenCalledExactlyOnceWith({id: null, name: 'Alpha', comment: 'a'});
    });

    it('keeps compact actions useful when pending edits leave the original data in place', () => {
        viewport(true, true, 360);
        const onPendingChange = vi.fn();
        const data = [[7, 'Alpha', 'a']];
        const view = (pendingChanges?: React.ComponentProps<typeof DataGrid>['pendingChanges']) => (
            <DataGrid
                {...rowProps}
                data={data}
                pendingChanges={pendingChanges}
                onPendingChange={onPendingChange}
            />
        );
        const {container, rerender} = render(view(), {wrapper: RightSidebarProvider});
        tap(cell(container, 0, 1));
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));

        rerender(
            view({
                [serializePkKey({id: 7})]: {pkOriginalValue: {id: 7}, changes: {name: 'Edited'}},
            }),
        );
        expect(cell(container, 0, 1)).toHaveTextContent('Edited');
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.revertSelected'}));
        expect(onPendingChange).toHaveBeenCalledExactlyOnceWith({id: 7}, 'name', undefined);
    });

    it('uses the latest insertion data for compact actions with the same tempId on a keyless grid', () => {
        viewport(true, true, 360);
        const duplicate = vi.fn();
        const view = (reading: number) => (
            <DataGrid
                tableName="samples"
                isKeyless
                columns={['region', 'reading']}
                pkColumns={['region']}
                data={[]}
                pendingInsertions={{
                    a: {tempId: 'a', data: {region: 'N', reading}, displayIndex: 0},
                }}
                onDuplicateRow={duplicate}
            />
        );
        const {container, rerender} = render(view(100.25), {wrapper: RightSidebarProvider});
        tap(cell(container, 0, 1));
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.actions'}));
        expect(screen.getByRole('button', {name: 'dataGrid.duplicateRow'})).toBeVisible();

        rerender(view(200.75));
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.duplicateRow'}));
        expect(duplicate).toHaveBeenCalledExactlyOnceWith({region: 'N', reading: 200.75});
    });

    it('dismisses compact actions when an insertion is replaced by a different tempId', () => {
        viewport(true, true, 360);
        const discard = vi.fn();
        const view = (tempId: string) => (
            <DataGrid
                {...rowProps}
                data={[]}
                pendingInsertions={{
                    [tempId]: {tempId, data: {id: 7, name: 'Alpha'}, displayIndex: 0},
                }}
                onDiscardInsertion={discard}
            />
        );
        const {container, rerender} = render(view('a'), {wrapper: RightSidebarProvider});
        tap(cell(container, 0, 1));
        const actions = screen.getByRole('button', {name: 'dataGrid.touch.actions'});
        fireEvent.click(actions);
        const revert = screen.getByRole('button', {name: 'dataGrid.revertSelected'});

        rerender(view('b'));
        fireEvent.click(revert);
        expect(discard).not.toHaveBeenCalled();
        expect(revert).not.toBeInTheDocument();
        expect(actions).toHaveAttribute('aria-expanded', 'false');
    });

    it.each([
        {key: 'ContextMenu', shiftKey: false, transposed: false},
        {key: 'F10', shiftKey: true, transposed: true},
    ])(
        'opens the selected cell menu with $key after a tap (transposed=$transposed)',
        ({key, shiftKey, transposed}) => {
            viewport(false, false, 1024);
            const {container} = render(
                <DataGrid
                    {...rowProps}
                    data={[[7, 'Before', 'comment']]}
                    transposed={transposed}
                />,
                {wrapper: RightSidebarProvider},
            );
            const target = cell(container, 0, 1);
            tap(target);
            const grid = target.closest<HTMLElement>('[tabindex="0"]')!;
            expect(grid).toHaveFocus();

            fireEvent.keyDown(grid, {key, shiftKey});
            expect(screen.getByRole('button', {name: 'contextMenu.openSidebar'})).toBeVisible();
        },
    );

    it('filters a touch long press without swallowing the next keyboard contextmenu event', () => {
        viewport(true, true, 360);
        const {container} = render(<DataGrid {...rowProps} data={[[7, 'Before', 'comment']]} />, {
            wrapper: RightSidebarProvider,
        });
        const target = cell(container, 0, 1);
        const editorAction = () => screen.queryByRole('button', {name: 'contextMenu.openSidebar'});

        fireEvent.pointerDown(target, ptr);
        fireEvent.contextMenu(target);
        expect(editorAction()).not.toBeInTheDocument();
        fireEvent.pointerUp(target, ptr);
        fireEvent.click(target, {detail: 1});
        fireEvent(
            target,
            new PointerEvent('contextmenu', {...ptr, bubbles: true, cancelable: true}),
        );
        expect(editorAction()).not.toBeInTheDocument();
        fireEvent.contextMenu(target, {detail: 1, button: 2});
        expect(editorAction()).not.toBeInTheDocument();

        fireEvent.contextMenu(target, {detail: 0, button: 0});
        expect(editorAction()).toBeVisible();
    });

    it.each([false, true])(
        'lets a cancelled header swipe pass but selects a later tap (transposed=%s)',
        (transposed) => {
            viewport(true, true, 360);
            const stage = vi.fn();
            const {container} = render(
                <RightSidebarProvider>
                    <DataGrid
                        {...rowProps}
                        transposed={transposed}
                        data={[
                            [1, 'First', 'one'],
                            [2, 'Second', 'two'],
                        ]}
                        onPendingChange={stage}
                    />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            const target = transposed
                ? container.querySelector('th[data-record-index="1"]')!
                : within(container.querySelector('tr[data-row-index="1"]')!).getByText('2', {
                      selector: 'td:not([data-col-index])',
                  });
            expect(target).not.toBeNull();
            fireEvent.pointerDown(target, ptr);
            fireEvent.pointerMove(target, {...ptr, clientX: 32});
            fireEvent.pointerCancel(target, ptr);
            fireEvent.click(target, {detail: 1});
            expect(screen.queryByRole('button', {name: 'rowEditor.title'})).not.toBeInTheDocument();
            tap(target);
            expect(screen.getByRole('button', {name: 'rowEditor.title'})).toBeVisible();
            expect(stage).not.toHaveBeenCalled();
        },
    );

    it('stages NULL and DEFAULT only to the grid that owns the compact draft, alongside a second mounted grid', async () => {
        viewport(true, true, 360);
        const stageA = vi.fn();
        const stageB = vi.fn();
        const {getByTestId} = render(
            <RightSidebarProvider>
                <div data-testid="a">
                    <DataGrid {...rowProps} data={[[1, 'Alpha', 'one']]} onPendingChange={stageA} />
                </div>
                <div data-testid="b">
                    <DataGrid {...rowProps} data={[[2, 'Beta', 'two']]} onPendingChange={stageB} />
                </div>
                <RightSidebar />
            </RightSidebarProvider>,
        );
        tap(cell(getByTestId('a'), 0, 1));
        tap(within(getByTestId('a')).getByRole('button', {name: 'dataGrid.touch.editCell'}));
        tap(await screen.findByRole('button', {name: 'dataGrid.setDefault'}));
        tap(screen.getByRole('button', {name: 'dataGrid.setNull'}));
        expect(stageA).not.toHaveBeenCalled();
        expect(stageB).not.toHaveBeenCalled();
        tap(screen.getByRole('button', {name: 'rowEditor.stageChanges'}));
        expect(stageA.mock.calls).toEqual([
            [{id: 1}, 'name', USE_DEFAULT_SENTINEL],
            [{id: 1}, 'comment', null],
        ]);
        expect(stageB).not.toHaveBeenCalled();
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    });

    it('limits deletion to the focused grid or the active grid on desktop body focus', () => {
        viewport(false, false, 820);
        const markA = vi.fn();
        const markB = vi.fn();
        const selectedRows = new Set([0]);
        render(
            <RightSidebarProvider>
                <DataGrid
                    {...rowProps}
                    data={[[1, 'Alpha', 'one']]}
                    selectedRows={selectedRows}
                    onMarkForDeletion={markA}
                />
                <DataGrid
                    {...rowProps}
                    data={[[2, 'Beta', 'two']]}
                    selectedRows={selectedRows}
                    onMarkForDeletion={markB}
                />
            </RightSidebarProvider>,
        );
        const [first, second] = screen.getAllByRole('table');
        fireEvent.mouseDown(first);
        expect(document.body).toHaveFocus();
        fireEvent.keyDown(document.body, {key: 'Backspace'});
        expect(markA.mock.calls).toEqual([[{id: 1}]]);
        expect.soft(markB).not.toHaveBeenCalled();
        markA.mockClear();
        markB.mockClear();

        const grid = second.closest<HTMLElement>('[tabindex="0"]')!;
        grid.focus();
        expect(grid).toHaveFocus();
        fireEvent.keyDown(grid, {key: 'Delete'});
        expect(markB.mock.calls).toEqual([[{id: 2}]]);
        expect(markA).not.toHaveBeenCalled();
    });

    it.each([true, false])(
        'resolves the original insertion after refresh (still present=%s)',
        async (present) => {
            viewport(false, true, 820);
            const stage = vi.fn();
            const stageExisting = vi.fn();
            const a = {tempId: 'a', data: {name: 'Alpha'}, displayIndex: 1};
            const b = {tempId: 'b', data: {name: 'Beta'}, displayIndex: 2};
            const view = (data: unknown[][], inserts: Record<string, typeof a>) => (
                <RightSidebarProvider>
                    <DataGrid
                        {...rowProps}
                        data={data}
                        pendingInsertions={inserts}
                        onPendingInsertionChange={stage}
                        onPendingChange={stageExisting}
                    />
                    <RightSidebar />
                </RightSidebarProvider>
            );
            const {container, rerender} = render(view([[1, 'One']], {a, b}));
            tap(cell(container, 2, 1));
            tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
            fireEvent.change(await screen.findByDisplayValue('Beta'), {
                target: {value: 'Beta edited'},
            });
            rerender(
                view(
                    [
                        [1, 'One'],
                        [2, 'Two'],
                    ],
                    present ? {a, b} : {a},
                ),
            );
            tap(screen.getByRole('button', {name: 'rowEditor.stageChanges'}));
            expect(stage.mock.calls).toEqual(present ? [['b', 'name', 'Beta edited']] : []);
            expect(stageExisting).not.toHaveBeenCalled();
            if (present) {
                expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
            } else {
                const panel = within(screen.getByRole('complementary'));
                expect(panel.getByRole('alert')).toHaveTextContent('dataGrid.pasteNotEditable');
                expect(panel.getByDisplayValue('Beta edited')).toBeVisible();
                tap(panel.getByRole('button', {name: 'rowEditor.cancel'}));
                expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
            }
        },
    );

    it.each(['moved', 'removed', 'read-only'])(
        'stages only to the original stored record after refresh (%s)',
        async (state) => {
            viewport(false, true, 820);
            const stage = vi.fn();
            const view = (data: unknown[][], readonly = false) => (
                <RightSidebarProvider>
                    <DataGrid
                        {...rowProps}
                        data={data}
                        readonly={readonly}
                        onPendingChange={stage}
                    />
                    <RightSidebar />
                </RightSidebarProvider>
            );
            const original = [5, 'Before'];
            const {container, rerender} = render(view([original]));
            tap(cell(container, 0, 1));
            tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
            fireEvent.change(await screen.findByDisplayValue('Before'), {target: {value: 'After'}});
            rerender(
                view(
                    state === 'removed' ? [[7, 'Other']] : [[7, 'Other'], original],
                    state === 'read-only',
                ),
            );
            tap(screen.getByRole('button', {name: 'rowEditor.stageChanges'}));
            expect(stage.mock.calls).toEqual(state === 'moved' ? [[{id: 5}, 'name', 'After']] : []);
            if (state !== 'moved') {
                const panel = within(screen.getByRole('complementary'));
                expect(panel.getByRole('alert')).toHaveTextContent('dataGrid.pasteNotEditable');
                expect(panel.getByDisplayValue('After')).toBeVisible();
                rerender(view([[7, 'Other'], original]));
                tap(panel.getByRole('button', {name: 'rowEditor.stageChanges'}));
                expect(stage).toHaveBeenCalledExactlyOnceWith({id: 5}, 'name', 'After');
            }
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
        },
    );

    it.each(['read-only', 'no metadata', 'untyped field', 'untyped empty name'] as const)(
        'withdraws both extension slots from the owning grid (%s), then restores staging',
        async (restriction) => {
            viewport(true, true, 360);
            const stage = vi.fn();
            const registry = rowSlotRegistry();
            const data = [[5, 'Before', 'sibling']];
            const field = restriction === 'untyped empty name' ? '' : 'name';
            const columns = ['id', field, 'comment'];
            const typedColumns = rowProps.columnMetadata.map((column) =>
                column.name === 'name' ? {...column, name: field} : column,
            );
            const view = (restricted: boolean) => (
                <PluginSlotContext.Provider value={registry}>
                    <RightSidebarProvider>
                        <DataGrid
                            {...rowProps}
                            data={data}
                            columns={columns}
                            readonly={restricted && restriction === 'read-only'}
                            columnMetadata={
                                !restricted || restriction === 'read-only'
                                    ? typedColumns
                                    : restriction === 'no metadata'
                                      ? undefined
                                      : typedColumns.filter(({name}) => name !== field)
                            }
                            onPendingChange={stage}
                        />
                        <RightSidebar />
                    </RightSidebarProvider>
                </PluginSlotContext.Provider>
            );
            const {container, rerender} = render(view(false));
            tap(cell(container, 0, 1));
            tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
            const panel = within(screen.getByRole('complementary'));
            fireEvent.change(await panel.findByDisplayValue('Before'), {
                target: {value: 'retained draft'},
            });
            expect(panel.getAllByTestId('row-slot')).toHaveLength(4);
            for (const slot of panel.getAllByTestId('row-slot')) {
                expect(slot).toHaveTextContent('sibling');
                expect(slot).not.toHaveTextContent('retained draft');
            }

            rerender(view(true));
            expect(panel.queryAllByTestId('row-slot')).toHaveLength(0);
            const input = panel.getByDisplayValue('retained draft');
            expect(input).toBeVisible();
            if (restriction !== 'no metadata') {
                expect(input).toBeDisabled();
                tap(panel.getByRole('button', {name: 'rowEditor.stageChanges'}));
                expect(panel.getByRole('alert')).toHaveTextContent('dataGrid.pasteNotEditable');
            }
            expect(stage).not.toHaveBeenCalled();

            rerender(view(false));
            expect(panel.getAllByTestId('row-slot')).toHaveLength(4);
            expect(panel.getByDisplayValue('retained draft')).toBeEnabled();
            tap(panel.getByRole('button', {name: 'rowEditor.stageChanges'}));
            expect(stage).toHaveBeenCalledExactlyOnceWith({id: 5}, field, 'retained draft');
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
        },
    );

    it.each(['generated', 'removed from results'] as const)(
        'disables a field that becomes %s and retries its draft without restaging other fields',
        async (restriction) => {
            viewport(true, true, 360);
            const stage = vi.fn();
            const registry = rowSlotRegistry();
            const view = (restricted: boolean) => {
                const removed = restricted && restriction === 'removed from results';
                return (
                    <PluginSlotContext.Provider value={registry}>
                        <RightSidebarProvider>
                            <DataGrid
                                {...rowProps}
                                columns={removed ? ['id', 'name'] : rowProps.columns}
                                data={removed ? [[7, 'Before']] : [[7, 'Before', 'Comment']]}
                                columnMetadata={rowProps.columnMetadata.map((column) => ({
                                    ...column,
                                    is_generated:
                                        restricted &&
                                        restriction === 'generated' &&
                                        column.name === 'comment',
                                }))}
                                onPendingChange={stage}
                            />
                            <RightSidebar />
                        </RightSidebarProvider>
                    </PluginSlotContext.Provider>
                );
            };
            const {container, rerender} = render(view(false));
            tap(cell(container, 0, 1));
            tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
            const panel = within(screen.getByRole('complementary'));
            const name = await panel.findByDisplayValue('Before');
            const comment = panel.getByDisplayValue('Comment');
            const slotColumns = () =>
                panel.getAllByTestId('row-slot').map((slot) => slot.getAttribute('data-column'));
            expect(slotColumns()).toEqual([null, 'id', 'name', 'comment']);
            fireEvent.change(comment, {target: {value: 'Still a draft'}});
            rerender(view(true));

            expect(panel.getByDisplayValue('Still a draft')).toBeDisabled();
            expect(name).toBeEnabled();
            expect(slotColumns()).toEqual([null, 'id', 'name']);
            fireEvent.change(name, {target: {value: 'Accepted'}});
            const stageButton = panel.getByRole('button', {name: 'rowEditor.stageChanges'});
            tap(stageButton);
            expect(stage).toHaveBeenCalledExactlyOnceWith({id: 7}, 'name', 'Accepted');
            expect(panel.getByRole('alert')).toHaveTextContent('dataGrid.pasteNotEditable');
            expect(panel.getByDisplayValue('Still a draft')).toBeVisible();
            expect(name).toHaveValue('Accepted');
            expect(stageButton).toBeEnabled();

            rerender(view(false));
            expect(panel.getByDisplayValue('Still a draft')).toBeEnabled();
            expect(slotColumns()).toEqual([null, 'id', 'name', 'comment']);
            tap(stageButton);
            expect(stage.mock.calls).toEqual([
                [{id: 7}, 'name', 'Accepted'],
                [{id: 7}, 'comment', 'Still a draft'],
            ]);
            expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
        },
    );

    it.each([true, false])(
        'keeps every composite PK column when a draft target moves or disappears (present=%s)',
        async (present) => {
            viewport(false, true, 820);
            const stage = vi.fn();
            const view = (data: unknown[][]) => (
                <RightSidebarProvider>
                    <DataGrid
                        tableName="items"
                        columns={['tenant', '__proto__', 'name']}
                        pkColumns={['tenant', '__proto__']}
                        columnMetadata={[
                            metadata('tenant', 'integer', true),
                            metadata('__proto__', 'integer', true),
                            metadata('name', 'text'),
                        ]}
                        data={data}
                        onPendingChange={stage}
                    />
                    <RightSidebar />
                </RightSidebarProvider>
            );
            const original = [1, 5, 'Before'];
            const replacement = [1, 7, 'Other'];
            const {container, rerender} = render(view([original]));
            tap(cell(container, 0, 2));
            tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
            fireEvent.change(await screen.findByDisplayValue('Before'), {target: {value: 'After'}});
            expect(stage).not.toHaveBeenCalled();
            rerender(view(present ? [replacement, original] : [replacement]));
            tap(screen.getByRole('button', {name: 'rowEditor.stageChanges'}));
            expect(stage.mock.calls).toStrictEqual(
                present ? [[{tenant: 1, ['__proto__']: 5}, 'name', 'After']] : [],
            );
        },
    );

    it('keeps the compact draft while visual viewport shrinks and Cancel stages nothing', async () => {
        viewport(true, true, 360);
        const keyboard = Object.assign(new EventTarget(), {height: 680, offsetTop: 0});
        vi.stubGlobal('visualViewport', keyboard);
        const stage = vi.fn();
        const {container} = render(
            <RightSidebarProvider>
                <DataGrid {...rowProps} data={[[7, 'Before', 'comment']]} onPendingChange={stage} />
                <RightSidebar />
            </RightSidebarProvider>,
        );
        tap(cell(container, 0, 1));
        tap(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
        const input = await screen.findByDisplayValue('Before');
        fireEvent.change(input, {target: {value: 'Not yet accepted'}});
        act(() => {
            keyboard.height = 260;
            keyboard.offsetTop = 85;
            keyboard.dispatchEvent(new Event('resize'));
        });
        const shell = screen.getByRole('complementary');
        expect(shell.style.getPropertyValue('--row-editor-height')).toBe('260px');
        expect(shell.style.getPropertyValue('--row-editor-top')).toBe('85px');
        expect(input).toHaveValue('Not yet accepted');
        tap(screen.getByRole('button', {name: 'rowEditor.cancel'}));
        expect(stage).not.toHaveBeenCalled();
        expect(shell).not.toBeInTheDocument();
    });

    it.each([
        ['a landscape tablet', true, 820],
        ['a desktop split pane', false, 400],
    ])('keeps an explicit draft when Edit cell opens in %s', async (_label, coarse, width) => {
        const setNarrow = viewport(false, coarse, width);
        const stage = vi.fn();
        const {container} = render(
            <RightSidebarProvider>
                <DataGrid {...rowProps} data={[[7, 'Before', 'comment']]} onPendingChange={stage} />
                <RightSidebar />
            </RightSidebarProvider>,
        );
        fireEvent.click(cell(container, 0, 1));
        fireEvent.click(screen.getByRole('button', {name: 'dataGrid.touch.editCell'}));
        const input = await screen.findByDisplayValue('Before');
        const stageChanges = screen.getByRole('button', {name: 'rowEditor.stageChanges'});
        expect(stageChanges).toBeDisabled();
        setNarrow(true);
        setNarrow(false);
        fireEvent.change(input, {target: {value: 'Not yet accepted'}});
        setNarrow(true);
        expect(stage).not.toHaveBeenCalled();
        expect(input).toHaveValue('Not yet accepted');
        tap(screen.getByRole('button', {name: 'rowEditor.resetDraft'}));
        expect(input).toHaveValue('Before');
        fireEvent.change(input, {target: {value: 'Discarded'}});
        tap(screen.getByRole('button', {name: 'rowEditor.cancel'}));
        expect(stage).not.toHaveBeenCalled();
        expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
    });

    it.each(['rowEditor.stageChanges', 'rowEditor.cancel', 'rowEditor.resetDraft'])(
        'pauses desktop selection follow for a narrow viewport draft until %s',
        async (finishWith) => {
            const setNarrow = viewport(false, false, 1024);
            const stage = vi.fn();
            const {container} = render(
                <RightSidebarProvider>
                    <DataGrid
                        {...rowProps}
                        data={[
                            [7, 'Alpha', 'a'],
                            [8, 'Beta', 'b'],
                            [9, 'Gamma', 'c'],
                        ]}
                        onPendingChange={stage}
                    />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            const select = (index: number) =>
                fireEvent.click(
                    within(container.querySelector(`tr[data-row-index="${index}"]`)!).getByText(
                        String(index + 1),
                        {selector: 'td:not([data-col-index])'},
                    ),
                );
            const toggleEditor = () =>
                act(() => window.dispatchEvent(new Event('tabularis:toggle-right-sidebar')));
            select(0);
            toggleEditor();
            const input = await screen.findByDisplayValue('Alpha');
            setNarrow(true);
            fireEvent.change(input, {target: {value: 'Alpha draft'}});
            setNarrow(false);
            select(1);
            expect(screen.getByDisplayValue('Alpha draft')).toBeVisible();
            expect(screen.queryByDisplayValue('Beta')).not.toBeInTheDocument();
            expect(stage).not.toHaveBeenCalled();

            fireEvent.click(screen.getByRole('button', {name: finishWith}));
            if (finishWith === 'rowEditor.resetDraft') {
                expect(await screen.findByDisplayValue('Beta')).toBeVisible();
            } else {
                expect(screen.queryByRole('complementary')).not.toBeInTheDocument();
                toggleEditor();
                expect(await screen.findByDisplayValue('Beta')).toBeVisible();
            }
            select(2);
            expect(await screen.findByDisplayValue('Gamma')).toBeVisible();
            expect(stage.mock.calls).toEqual(
                finishWith === 'rowEditor.stageChanges' ? [[{id: 7}, 'name', 'Alpha draft']] : [],
            );
        },
    );

    it('still stages a desktop sidebar edit immediately', async () => {
        viewport(false, false, 1024);
        const stage = vi.fn();
        const {container} = render(
            <PluginSlotContext.Provider value={rowSlotRegistry()}>
                <RightSidebarProvider>
                    <DataGrid
                        {...rowProps}
                        data={[[7, 'Before', 'comment']]}
                        onPendingChange={stage}
                    />
                    <RightSidebar />
                </RightSidebarProvider>
            </PluginSlotContext.Provider>,
        );
        const recordHeader = within(container.querySelector('tr[data-row-index="0"]')!).getByText(
            '1',
            {
                selector: 'td:not([data-col-index])',
            },
        );
        fireEvent.click(recordHeader);
        act(() => window.dispatchEvent(new Event('tabularis:toggle-right-sidebar')));
        const input = await screen.findByDisplayValue('Before');
        expect(within(screen.getByRole('complementary')).getAllByTestId('row-slot')).toHaveLength(
            4,
        );
        expect(
            screen.queryByRole('button', {name: 'rowEditor.stageChanges'}),
        ).not.toBeInTheDocument();
        fireEvent.change(input, {target: {value: 'Immediate'}});
        expect(stage).toHaveBeenCalledExactlyOnceWith({id: 7}, 'name', 'Immediate');
    });

    it.each([false, true])(
        'uses a selected logical address for FK navigation (transposed=%s)',
        (transposed) => {
            viewport(true, true, 360);
            const fk = {
                name: 'author_fk',
                column_name: 'author_id',
                ref_table: 'people',
                ref_column: 'id',
            };
            const navigate = vi.fn();
            const {container} = render(
                <RightSidebarProvider>
                    <DataGrid
                        readonly
                        transposed={transposed}
                        columns={['id', 'author_id']}
                        data={[
                            [1, 7],
                            [2, 8],
                        ]}
                        tableName="posts"
                        foreignKeys={[fk]}
                        onForeignKeyNavigate={navigate}
                    />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            const target = cell(container, 1, 1);
            tap(target);
            tap(within(target).getByRole('button', {name: 'dataGrid.openReferenced'}));
            expect(navigate).toHaveBeenCalledExactlyOnceWith(fk, 8);
        },
    );

    it.each([false, true])(
        'previews an untyped SQL BLOB without edits or row extension context (transposed=%s)',
        async (transposed) => {
            viewport(true, true, 360);
            const stage = vi.fn();
            const getSlotContributions = vi.fn(() => []);
            const {container} = render(
                <PluginSlotContext.Provider
                    value={{
                        contributions: [],
                        register: vi.fn(),
                        registerAll: vi.fn(),
                        getSlotContributions,
                    }}
                >
                    <RightSidebarProvider>
                        <DataGrid
                            readonly
                            transposed={transposed}
                            columns={['attachment', 'private_note']}
                            data={[
                                ['BLOB:2:application/octet-stream:AP8=', 'unrelated value'],
                                ['BLOB_UPLOAD_REF:2:application/octet-stream:example'],
                            ]}
                            onPendingChange={stage}
                        />
                        <RightSidebar />
                    </RightSidebarProvider>
                </PluginSlotContext.Provider>,
            );
            const plainCell = cell(container, 1, 0);
            tap(plainCell);
            expect(
                within(plainCell).queryByRole('button', {name: 'blobInput.openSidebar'}),
            ).not.toBeInTheDocument();
            const blobCell = cell(container, 0, 0);
            tap(blobCell);
            expect(
                screen.queryByRole('button', {name: 'dataGrid.touch.editCell'}),
            ).not.toBeInTheDocument();
            tap(within(blobCell).getByRole('button', {name: 'blobInput.openSidebar'}));
            const panel = within(await screen.findByRole('complementary'));
            expect(await panel.findByText('application/octet-stream')).toBeVisible();
            expect(panel.getByText('2 B')).toBeVisible();
            expect(panel.getByRole('button', {name: 'blobInput.uploadFile'})).toBeDisabled();
            expect(panel.getByRole('button', {name: 'blobInput.delete'})).toBeDisabled();
            expect(
                panel.queryByRole('button', {name: 'rowEditor.stageChanges'}),
            ).not.toBeInTheDocument();
            tap(panel.getByRole('button', {name: 'blobInput.download'}));
            await waitFor(() => expect(platform.downloadFile).toHaveBeenCalledOnce());
            expect(platform.downloadFile).toHaveBeenCalledWith(
                expect.objectContaining({contents: new Uint8Array([0, 255])}),
            );
            expect(platform.fetchDatabaseBlob).not.toHaveBeenCalled();
            expect(stage).not.toHaveBeenCalled();
            expect(getSlotContributions).not.toHaveBeenCalledWith(
                'row-editor-sidebar.header.actions',
                expect.anything(),
            );
            expect(getSlotContributions).not.toHaveBeenCalledWith(
                'row-editor-sidebar.field.after',
                expect.anything(),
            );
        },
    );

    it.each([
        [false, 'attachment'],
        [true, 'attachment'],
        [false, ''],
        [true, ''],
    ] as const)(
        'keeps an untyped BLOB preview native (transposed=%s, field=%j)',
        async (transposed, field) => {
            viewport(true, true, 360);
            const registry = rowSlotRegistry();
            const stage = vi.fn();
            const columns = ['id', field, 'note'];
            const data = [[5, 'BLOB:2:application/octet-stream:AP8=', 'sibling']];
            const siblings = [metadata('id', 'integer', true), metadata('note', 'text')];
            const view = (typed: boolean) => (
                <PluginSlotContext.Provider value={registry}>
                    <RightSidebarProvider>
                        <DataGrid
                            tableName="files"
                            pkColumns={['id']}
                            transposed={transposed}
                            columns={columns}
                            data={data}
                            columnMetadata={
                                typed ? [...siblings, metadata(field, 'blob')] : siblings
                            }
                            onPendingChange={stage}
                        />
                        <RightSidebar />
                    </RightSidebarProvider>
                </PluginSlotContext.Provider>
            );
            const {container, rerender} = render(view(false));
            const target = cell(container, 0, 1);
            tap(target);
            tap(within(target).getByRole('button', {name: 'blobInput.openSidebar'}));
            const panel = within(screen.getByRole('complementary'));
            tap(await panel.findByRole('button', {name: 'blobInput.download'}));
            await waitFor(() =>
                expect(platform.downloadFile).toHaveBeenCalledWith(
                    expect.objectContaining({contents: new Uint8Array([0, 255])}),
                ),
            );
            expect(panel.getByRole('button', {name: 'blobInput.uploadFile'})).toBeDisabled();
            expect(panel.queryAllByTestId('row-slot')).toHaveLength(0);
            rerender(view(true));
            expect(panel.queryAllByTestId('row-slot')).toHaveLength(0);
            for (const slot of rowEditorSlots) {
                expect(registry.getSlotContributions).not.toHaveBeenCalledWith(
                    slot,
                    expect.anything(),
                );
            }
        },
    );

    it.each(['coarse', 'hybrid', 'hybrid empty name', 'mouse'])(
        'uses the activating gesture for writable BLOBs (%s)',
        async (device) => {
            viewport(false, device === 'coarse', device === 'coarse' ? 820 : 1024);
            const field = device === 'hybrid empty name' ? '' : 'attachment';
            const stage = vi.fn();
            const {container} = render(
                <RightSidebarProvider>
                    <DataGrid
                        tableName="files"
                        pkColumns={['id']}
                        columns={['id', field]}
                        data={[[5, 'BLOB:2:application/octet-stream:AA==']]}
                        columnMetadata={[metadata('id', 'integer', true), metadata(field, 'blob')]}
                        onPendingChange={stage}
                    />
                    <RightSidebar />
                </RightSidebarProvider>,
            );
            const mouse = (el: Element) => {
                fireEvent.pointerDown(el, {pointerType: 'mouse'});
                fireEvent.pointerUp(el, {pointerType: 'mouse'});
                fireEvent.click(el, {detail: 1});
            };
            (device === 'coarse' ? tap : mouse)(cell(container, 0, 1));
            const open = () =>
                (device === 'mouse' ? mouse : tap)(
                    screen.getByRole('button', {name: 'blobInput.openSidebar'}),
                );
            open();
            const remove = await screen.findByRole('button', {name: 'blobInput.delete'});
            if (device === 'mouse') {
                mouse(remove);
            } else {
                tap(remove);
                expect(stage).not.toHaveBeenCalled();
                tap(screen.getByRole('button', {name: 'rowEditor.cancel'}));
                expect(stage).not.toHaveBeenCalled();
                open();
                expect(
                    await screen.findByRole('button', {name: 'rowEditor.stageChanges'}),
                ).toBeDisabled();
                tap(screen.getByRole('button', {name: 'blobInput.delete'}));
                expect(stage).not.toHaveBeenCalled();
                tap(screen.getByRole('button', {name: 'rowEditor.stageChanges'}));
            }
            expect(stage).toHaveBeenCalledExactlyOnceWith({id: 5}, field, null);
        },
    );

    it('allows downloading an existing read-only BLOB while leaving upload and delete disabled', async () => {
        viewport(true, true, 360);
        const {container} = render(
            <RightSidebarProvider>
                <DataGrid
                    readonly
                    tableName="files"
                    pkColumns={['id']}
                    connectionId="local"
                    columns={['id', 'attachment']}
                    data={[[5, 'BLOB:2:application/octet-stream:AA==']]}
                    columnMetadata={[
                        metadata('id', 'integer', true),
                        metadata('attachment', 'blob'),
                    ]}
                />
                <RightSidebar />
            </RightSidebarProvider>,
        );
        tap(cell(container, 0, 1));
        tap(screen.getByRole('button', {name: 'blobInput.openSidebar'}));
        const download = await screen.findByRole('button', {name: 'blobInput.download'});
        const upload = screen.getByRole('button', {name: 'blobInput.uploadFile'});
        const remove = screen.getByRole('button', {name: 'blobInput.delete'});
        expect(upload).toBeDisabled();
        expect(remove).toBeDisabled();
        tap(upload);
        tap(remove);
        expect(platform.chooseBlob).not.toHaveBeenCalled();
        expect(download).toBeEnabled();
        tap(download);
        await waitFor(() => expect(platform.downloadFile).toHaveBeenCalledOnce());
        expect(platform.fetchDatabaseBlob).toHaveBeenCalledExactlyOnceWith({
            connectionId: 'local',
            table: 'files',
            colName: 'attachment',
            pkMap: {id: 5},
        });
        expect(platform.downloadFile).toHaveBeenCalledWith(
            expect.objectContaining({
                contents: new Uint8Array([0, 255]),
            }),
        );
    });

    it.each([
        ['missing key', undefined, 'BLOB:2:application/octet-stream:AA=='],
        ['null key', null, 'BLOB:2:application/octet-stream:AA=='],
        ['stored text resembling an editor reference', 5, 'BLOB_FILE_REF:2:image/png:example.png'],
    ])('does not download a read-only BLOB with %s', async (_label, key, value) => {
        viewport(true, true, 360);
        const {container} = render(
            <RightSidebarProvider>
                <DataGrid
                    readonly
                    tableName="files"
                    connectionId="local"
                    pkColumns={['id']}
                    columns={['id', 'attachment']}
                    data={[[key, value]]}
                    columnMetadata={[
                        metadata('id', 'integer', true),
                        metadata('attachment', 'blob'),
                    ]}
                />
                <RightSidebar />
            </RightSidebarProvider>,
        );
        tap(cell(container, 0, 1));
        tap(screen.getByRole('button', {name: 'blobInput.openSidebar'}));
        const download = await screen.findByRole('button', {name: /blobInput\.download/});
        expect(download).toBeDisabled();
        tap(download);
        expect(platform.fetchDatabaseBlob).not.toHaveBeenCalled();
        expect(platform.previewBlobReference).not.toHaveBeenCalled();
        expect(platform.fetchBlobReference).not.toHaveBeenCalled();
        expect(platform.downloadFile).not.toHaveBeenCalled();
    });
});
