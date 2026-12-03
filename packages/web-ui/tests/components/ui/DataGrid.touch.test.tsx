import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {DataGrid} from '@/components/ui/DataGrid';
import {RightSidebar} from '@/components/layout/RightSidebar';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import {PluginSlotContext, type PluginSlotRegistryType} from '@/contexts/PluginSlotContext';
import {USE_DEFAULT_SENTINEL} from '@/utils/dataGrid';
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
