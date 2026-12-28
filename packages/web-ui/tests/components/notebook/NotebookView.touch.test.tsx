import {readFileSync} from 'node:fs';
import {useCallback, useState} from 'react';
import {flushSync} from 'react-dom';
import userEvent from '@testing-library/user-event';
import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {NotebookView} from '@/components/notebook/NotebookView';
import {TabSwitcherModal} from '@/components/modals/TabSwitcherModal';
import {useTabSwitcher} from '@/hooks/useTabSwitcher';
import {KeybindingsProvider} from '@/contexts/KeybindingsProvider';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import type {QueryResult, Tab} from '@/types/editor';
import {MEDIA_QUERIES} from '@/utils/responsive';
import {registerPendingEditorFlush} from '@/utils/pendingEditorChanges';
import {isNotebookRunActive} from '@/utils/notebookRunAll';
import type {NotebookCell, NotebookParam} from '@/types/notebook';
import {
    _resetForTesting,
    createNotebookFromState,
    deleteNotebook,
    flushAllPendingSaves,
    getNotebookState,
} from '@/utils/notebookStore';
import {createScratchDatabase} from './scratchDatabase';

// These tests mount whole notebooks (two of them in a split) and walk them with
// the keyboard, so a single test takes 2-5 s on an idle machine. The default
// 5 s limit made them fail at random on loaded CI runners.
vi.setConfig({testTimeout: 30_000});

const client = vi.hoisted(() => ({call: vi.fn(), callUnmigrated: vi.fn()}));
vi.mock('lucide-react', () => vi.importActual('lucide-react'));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));
const downloadFile = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({downloadFile}),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeDriver: 'postgres',
        activeCapabilities: {sql_dialect: 'postgres', identifier_quote: '"'},
        activeSchema: null,
        selectedDatabases: [],
        connections: [],
        getConnectionData: () => undefined,
        connectionDataMap: {},
    }),
}));
const showAlert = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert})}));
const settings = vi.hoisted(() => ({resultPageSize: 50, safetyConfirmationDelayEnabled: false}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings})}));
vi.mock('@/hooks/useEditorTheme', () => ({useEditorTheme: () => ({id: 'tabularis-dark'})}));
vi.mock('@/hooks/useSqlAutocompleteRegistration', () => ({
    useSqlAutocompleteRegistration: vi.fn(),
}));
const renderEditor = vi.hoisted(() => vi.fn());
// Only replace the Monaco surface. Keep SqlEditorWrapper's real pending edits,
// the notebook's execution plan/store and the virtualized DataGrid.
vi.mock('@/components/ui/LazyMonaco', () => ({
    MonacoEditor: ({
        defaultValue,
        value,
        onChange,
    }: {
        defaultValue: string;
        value?: string;
        onChange: (value: string) => void;
    }) => {
        if (value !== undefined) return <pre>{value}</pre>;
        renderEditor(defaultValue);
        return (
            <textarea
                aria-label="SQL buffer"
                defaultValue={defaultValue}
                onChange={(e) => onChange(e.target.value)}
            />
        );
    },
}));

const result: QueryResult = {
    columns: ['id', 'a'.repeat(250), 'description', 'total'],
    rows: [[7, 'notebook output', 'x'.repeat(500), 42]],
    affected_rows: 0,
};

function viewport(width: number, coarse: boolean) {
    const wide = Object.assign(new EventTarget(), {matches: width >= 1024});
    const intermediate = Object.assign(new EventTarget(), {matches: width >= 768});
    const pointer = Object.assign(new EventTarget(), {matches: coarse});
    const queries = new Map<string, typeof wide>([
        [MEDIA_QUERIES.wide, wide],
        [MEDIA_QUERIES.intermediate, intermediate],
        [MEDIA_QUERIES.coarsePointer, pointer],
    ]);
    const other = Object.assign(new EventTarget(), {matches: false});
    vi.stubGlobal('matchMedia', (media: string) => queries.get(media) ?? other);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => width);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(() => width);
    return (next: number) =>
        act(() => {
            width = next;
            wide.matches = next >= 1024;
            intermediate.matches = next >= 768;
            for (const media of queries.values()) media.dispatchEvent(new Event('change'));
        });
}

async function createTab(title: string, cells: NotebookCell[], params?: NotebookParam[]) {
    const {notebookId} = await createNotebookFromState(title, {cells, params}, 'db', client);
    return {
        id: 'tab',
        title,
        type: 'notebook',
        notebookId,
        connectionId: 'db',
        query: '',
        result: null,
        error: '',
        executionTime: null,
        page: 1,
        activeTable: null,
        pkColumns: null,
    } satisfies Tab;
}

async function openNotebook(
    params?: NotebookParam[],
    initialCells: NotebookCell[] = [
        {type: 'sql', id: 'sql', content: 'SELECT 1'},
        {type: 'markdown', id: 'notes', content: '# Notes'},
    ],
) {
    const tab = await createTab('Example', initialCells, params);
    const {notebookId} = tab;
    const updateTab = vi.fn();
    const {container} = render(
        <KeybindingsProvider>
            <RightSidebarProvider>
                <NotebookView tab={tab} updateTab={updateTab} connectionId="db" isActive />
            </RightSidebarProvider>
        </KeybindingsProvider>,
    );
    const cells = () => getNotebookState(notebookId)!.cells;
    return {container, cells, updateTab, notebookId};
}

// Editor keeps inactive notebook tabs mounted, hiding only their container.
function NotebookTabs({tabs}: {tabs: Tab[]}) {
    const [activeTabId, activate] = useState(tabs[0].id);
    const switcher = useTabSwitcher({
        tabs,
        activeTabId,
        enabled: true,
        connectionId: 'db',
        getRecentTabIds: () => tabs.map((tab) => tab.id),
        setActiveTabId: useCallback((id: string) => activate(id), []),
    });
    return (
        <KeybindingsProvider>
            <RightSidebarProvider>
                {tabs.map((tab) => (
                    <div
                        key={tab.id}
                        data-tab={tab.title}
                        style={{display: tab.id === activeTabId ? 'flex' : 'none'}}
                    >
                        <NotebookView
                            tab={tab}
                            updateTab={vi.fn()}
                            connectionId="db"
                            isActive={tab.id === activeTabId}
                        />
                    </div>
                ))}
                <TabSwitcherModal
                    isOpen={switcher.isOpen}
                    tabs={switcher.tabs}
                    activeTabId={activeTabId}
                    onSelect={switcher.select}
                    onClose={vi.fn()}
                    onDismiss={switcher.dismiss}
                />
            </RightSidebarProvider>
        </KeybindingsProvider>
    );
}

const readCell: NotebookCell = {type: 'sql', id: 'sql', content: 'SELECT 1'};
const deleteCell: NotebookCell = {type: 'sql', id: 'delete', content: 'DELETE FROM scratch'};
const insertCell: NotebookCell = {
    type: 'sql',
    id: 'insert',
    content: 'INSERT INTO scratch VALUES (42)',
};

async function openPair(replace = false, cells: NotebookCell[] = [readCell]) {
    vi.useFakeTimers();
    // Reused cell ids must not transfer actions to the replacement document.
    const a = await createTab('Note A', cells);
    const b = await createTab('Note B', [{type: 'sql', id: 'sql', content: 'SELECT 2'}]);
    const view = render(<NotebookTabs tabs={replace ? [a] : [a, {...b, id: 'other'}]} />);
    const settle = () => act(() => vi.advanceTimersByTimeAsync(1500));
    await settle();
    client.call.mockClear();
    const preview = async () => {
        await act(async () => {
            fireEvent.keyDown(document.activeElement ?? window, {key: 'Tab', ctrlKey: true});
        });
        expect(screen.getByText('editor.tabSwitcher.title')).toBeVisible();
    };
    const switchTo = async (tab: typeof a) => {
        if (replace) view.rerender(<NotebookTabs tabs={[tab]} />);
        else {
            await preview();
            fireEvent.keyUp(window, {key: 'Control'});
        }
        expect(screen.queryByText('editor.tabSwitcher.title')).toBeNull();
        const [editor] = screen.getAllByRole('textbox', {name: 'SQL buffer'});
        expect(editor.closest('[data-tab]')).toHaveAttribute('data-tab', tab.title);
    };
    return {a, b, preview, switchTo, settle};
}

const button = (name: string) => screen.getByRole('button', {name: `editor.notebook.${name}`});
const sql = () => screen.getByRole('textbox', {name: 'SQL buffer'});
const notes = () => screen.getByRole('combobox', {name: 'editor.notebook.markdownCell'});
function tap(element: Element) {
    const pointer = {pointerType: 'touch', pointerId: 5, clientX: 30, clientY: 40};
    fireEvent.pointerDown(element, pointer);
    fireEvent.pointerUp(element, pointer);
    fireEvent.click(element, {detail: 1});
}
const escape = () => fireEvent.keyDown(document.activeElement ?? document, {key: 'Escape'});

async function tabTo(user: ReturnType<typeof userEvent.setup>, target: HTMLElement, shift = false) {
    for (let i = 0; i < 50 && document.activeElement !== target; i++) await user.tab({shift});
    expect(target).toHaveFocus();
}

async function saveFromToolbar() {
    tap(screen.getAllByRole('button', {name: 'editor.notebook.moreActions'})[0]);
    await act(async () => tap(screen.getByRole('button', {name: 'common.save'})));
}

const queries = () =>
    client.call.mock.calls.filter(([cmd]) => cmd === 'execute_query').map(([, args]) => args.query);

// Execute writes at the RPC boundary so skipping one cell cannot hide a later write.
function scratchTable() {
    const db = createScratchDatabase();
    client.call.mockImplementation(async (command: string, args: {query: string}) => {
        if (command === 'execute_query') return db.execute(args.query);
    });
    return () => ({queries: queries(), rows: db.values()});
}

const saves = () => client.call.mock.calls.filter(([cmd]) => cmd === 'save_notebook');
const paramName = () => screen.getByLabelText('editor.notebook.paramName');
const paramValue = () => screen.getByLabelText('editor.notebook.paramValue');

beforeEach(() => {
    settings.safetyConfirmationDelayEnabled = false;
    showAlert.mockClear();
    downloadFile.mockClear();
    renderEditor.mockClear();
    client.call
        .mockReset()
        .mockImplementation(async (command: string) =>
            command === 'execute_query' ? result : undefined,
        );
});
afterEach(() => {
    _resetForTesting();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Notebook editing on touch and narrow screens', () => {
    it('runs the edited SQL and keeps the grid, editors and pending changes through panels and rotation', async () => {
        const rotate = viewport(320, true);
        const {cells} = await openNotebook();
        const editor = sql();
        const markdown = notes();
        fireEvent.change(editor, {target: {value: 'SELECT 7'}});
        tap(button('runCell'));
        const output = await screen.findByText('notebook output');
        expect(client.call).toHaveBeenCalledWith(
            'execute_query',
            expect.objectContaining({query: 'SELECT 7'}),
        );
        expect(output.closest('.overflow-x-auto')).toHaveClass('min-w-0', 'max-w-full');
        expect(output.closest('[data-compact]')).toHaveAttribute('data-compact', 'true');
        tap(output.closest('td')!);
        expect(screen.getByRole('button', {name: 'dataGrid.touch.actions'})).toBeEnabled();
        const liveResult = cells()[0].result;
        vi.useFakeTimers();
        client.call.mockClear();
        fireEvent.change(editor, {target: {value: 'SELECT 8'}});
        fireEvent.change(markdown, {target: {value: '# Draft'}});
        tap(button('outline'));
        expect(screen.getByText('Draft')).toBeVisible();
        tap(button('parameters'));
        expect(screen.queryByText('Draft')).toBeNull();
        expect(screen.getByLabelText('editor.notebook.paramName')).toBeVisible();
        tap(button('history.title'));
        expect(screen.getByRole('region', {name: 'editor.notebook.history.title'})).toBeVisible();
        escape();
        expect(button('history.title')).toHaveFocus();
        tap(button('executionHistory'));
        expect(button('restoreExecution')).toBeVisible();
        escape();
        expect(button('executionHistory')).toHaveAttribute('aria-expanded', 'false');
        tap(button('outline'));
        rotate(1152);
        expect(screen.getByLabelText('editor.notebook.filterOutline')).toBeVisible();
        rotate(375);
        tap(screen.getByRole('button', {name: 'common.close'}));
        expect(button('outline')).toHaveAttribute('aria-expanded', 'false');
        expect(sql()).toBe(editor);
        expect(notes()).toBe(markdown);
        expect(editor).toHaveValue('SELECT 8');
        expect(markdown).toHaveValue('# Draft');
        expect(screen.getByText('notebook output')).toBe(output);
        expect(cells()[0]).toMatchObject({content: 'SELECT 7'});
        expect(cells()[0].result).toBe(liveResult);
        expect(cells()[1].content).toBe('# Draft');
        expect(client.call.mock.calls.filter(([cmd]) => cmd === 'save_notebook')).toHaveLength(0);
        await saveFromToolbar();
        const [save] = saves();
        expect(
            JSON.parse(save?.[1].content).cells.map((cell: {content: string}) => cell.content),
        ).toEqual(['SELECT 8', '# Draft']);
    });

    it.each([
        [1200, false],
        [1200, true],
        [700, false],
    ] as const)('settles after a pane resize (viewport %i, coarse %s)', async (width, coarse) => {
        viewport(width, coarse);
        // jsdom lacks layout and observer delivery. Feed the observed element's
        // content box back after each render, including any change in padding.
        const observers = new Map<Element, (width: number) => void>();
        vi.stubGlobal(
            'ResizeObserver',
            class implements ResizeObserver {
                private readonly callback: ResizeObserverCallback;
                constructor(callback: ResizeObserverCallback) {
                    this.callback = callback;
                }
                observe(target: Element) {
                    observers.set(target, (size) => {
                        const contentRect = new DOMRect(0, 0, size, 40);
                        this.callback([{target, contentRect} as ResizeObserverEntry], this);
                    });
                }
                unobserve(target: Element) {
                    observers.delete(target);
                }
                disconnect() {
                    observers.clear();
                }
            },
        );
        const {container} = await openNotebook();
        const style = document.createElement('style');
        const notebookCss = readFileSync(
            'packages/web-ui/src/components/notebook/notebook.css',
            'utf8',
        );
        // Tailwind px-2 at the default 14px root, followed by the notebook overrides.
        style.textContent = `.px-2 { padding-inline: 7px; } ${notebookCss}`;
        container.append(style);
        const toolbar = container.querySelector<HTMLElement>('.notebook-toolbar')!;
        const target = [...observers.keys()].find((element) => element.contains(toolbar))!;
        const notify = observers.get(target)!;
        for (const pane of [630, 640, 641, 650, 654, 655, 660, 640]) {
            const deliveries: number[] = [];
            for (let frame = 0; frame < 4; frame++) {
                const padding = parseFloat(getComputedStyle(target).paddingInline) || 0;
                const content = pane - 2 * padding;
                if (content === deliveries.at(-1)) break;
                deliveries.push(content);
                act(() => notify(content));
            }
            expect(deliveries, `pane ${pane}`).toEqual([pane]);
            const actions = within(toolbar);
            const action = coarse || width < 768 || pane <= 640 ? 'moreActions' : 'undo';
            expect(actions.getByRole('button', {name: `editor.notebook.${action}`})).toBeVisible();
        }
    });

    it.each(['succeeds', 'fails'])(
        'does not acknowledge Save while a pending delete %s',
        async (outcome) => {
            viewport(1200, true);
            vi.useFakeTimers();
            const {notebookId, cells} = await openNotebook();
            const removal = Promise.withResolvers<void>();
            client.call.mockReturnValueOnce(removal.promise);
            const deleting = deleteNotebook(notebookId, 'db', client);
            fireEvent.change(sql(), {target: {value: 'SELECT 9123'}});
            await saveFromToolbar();
            expect(cells()[0].content).toBe('SELECT 9123');
            expect(saves()).toHaveLength(0);
            expect(showAlert).toHaveBeenCalledExactlyOnceWith('editor.notebook.saveFailed', {
                kind: 'error',
            });

            if (outcome === 'succeeds') {
                removal.resolve();
                await deleting;
                await vi.advanceTimersByTimeAsync(3000);
                expect(getNotebookState(notebookId)).toBeUndefined();
                expect(saves()).toHaveLength(0);
            } else {
                fireEvent.change(sql(), {target: {value: 'SELECT 9124'}});
                await act(() => vi.advanceTimersByTimeAsync(2000));
                expect(saves()).toHaveLength(0);
                removal.reject(new Error('busy'));
                await expect(deleting).rejects.toThrow('busy');
                await vi.advanceTimersByTimeAsync(1500);
                expect(saves()).toHaveLength(1);
                expect(JSON.parse(saves()[0][1].content).cells[0].content).toBe('SELECT 9124');
            }
        },
    );

    it('retries an unsaved edit on shutdown without acknowledging a rejected Save', async () => {
        viewport(320, true);
        vi.useFakeTimers();
        await openNotebook();
        fireEvent.change(sql(), {target: {value: 'SELECT 987'}});
        client.call.mockRejectedValueOnce(new Error('disk full'));
        await saveFromToolbar();
        expect(showAlert).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining('editor.notebook.saveFailed'),
            {kind: 'error'},
        );
        await flushAllPendingSaves();
        expect(saves()).toHaveLength(2);
        expect(JSON.parse(saves()[1][1].content).cells[0].content).toBe('SELECT 987');
        expect(showAlert).toHaveBeenCalledOnce();
    });

    it.each([375, 1200])(
        'closes only the focused toolbar menu before cell history (%i px)',
        async (width) => {
            viewport(width, width === 375);
            const user = userEvent.setup();
            await openNotebook();
            const history = button('executionHistory');
            const trigger = button('export');
            await user.click(history);
            await user.click(trigger);
            const item = button('exportHtml');
            expect(item.closest('.notebook') === null).toBe(width === 375);
            item.focus();
            await user.keyboard('{Escape}');
            expect(trigger).toHaveFocus();
            expect(trigger).toHaveAttribute('aria-expanded', 'false');
            expect(history).toHaveAttribute('aria-expanded', 'true');
            await user.keyboard('{Escape}');
            expect(history).toHaveAttribute('aria-expanded', 'false');
            expect(trigger).toHaveFocus();
        },
    );

    it.each(
        [375, 1440].flatMap((width) =>
            ['addCell', 'export'].flatMap((menu) =>
                ['trigger', 'item'].map((focus) => ({width, menu, focus})),
            ),
        ),
    )(
        'dismisses the replacement $menu menu before cell history ($width px, $focus)',
        async ({width, menu, focus}) => {
            viewport(width, width === 375);
            const user = userEvent.setup();
            const {cells} = await openNotebook(undefined, [readCell]);
            await flushAllPendingSaves();
            client.call.mockClear();
            const first = screen.getByTitle(
                `editor.notebook.${menu === 'export' ? 'addCell' : 'export'}`,
            );
            const trigger = screen.getByTitle(`editor.notebook.${menu}`);
            const history = button('executionHistory');
            await user.click(first);
            // Keyboard activation leaves the old menu open until the new one replaces it.
            await tabTo(user, history, width === 375);
            await user.keyboard('{Enter}');
            await tabTo(user, trigger, true);
            expect(first).toHaveAttribute('aria-expanded', 'true');
            await user.keyboard('{Enter}');
            expect(first).toHaveAttribute('aria-expanded', 'false');
            expect(trigger).toHaveAttribute('aria-expanded', 'true');
            expect(history).toHaveAttribute('aria-expanded', 'true');
            if (focus === 'item')
                await tabTo(user, button(menu === 'export' ? 'exportHtml' : 'sqlCell'));
            else expect(trigger).toHaveFocus();

            await user.keyboard('{Escape}');
            expect.soft(trigger).toHaveAttribute('aria-expanded', 'false');
            expect.soft(trigger).toHaveFocus();
            expect.soft(history).toHaveAttribute('aria-expanded', 'true');
            // Enter must reopen the menu, not add a cell or start an export.
            await user.keyboard('{Enter}');
            await flushAllPendingSaves();
            expect.soft(cells()).toEqual([readCell]);
            expect.soft(saves()).toEqual([]);
            expect.soft(downloadFile).not.toHaveBeenCalled();
            expect(trigger).toHaveAttribute('aria-expanded', 'true');
        },
    );

    it('dismisses Parameters before cell history when switching directly from Outline', async () => {
        viewport(375, true);
        const user = userEvent.setup();
        await openNotebook();
        const history = button('executionHistory');
        const parameters = button('parameters');
        await user.click(button('outline'));
        await user.click(history);
        expect(button('outline')).toHaveAttribute('aria-expanded', 'true');
        await user.click(parameters);
        expect(parameters).toHaveAttribute('aria-expanded', 'true');
        expect(history).toHaveAttribute('aria-expanded', 'true');
        await user.keyboard('{Escape}');
        expect(parameters).toHaveAttribute('aria-expanded', 'false');
        expect(history).toHaveAttribute('aria-expanded', 'true');
        await user.keyboard('{Escape}');
        expect(history).toHaveAttribute('aria-expanded', 'false');
    });

    it('keeps More behind newer cell history when Stop on error changes', async () => {
        viewport(375, true);
        const user = userEvent.setup();
        await openNotebook(undefined, [readCell]);
        const more = screen.getAllByTitle('editor.notebook.moreActions')[0];
        const history = button('executionHistory');
        await user.click(more);
        await tabTo(user, history, true);
        await user.keyboard('{Enter}');
        const stop = button('stopOnError');
        await user.click(stop);
        expect(stop).toHaveAttribute('aria-pressed', 'true');
        expect(history).toHaveAttribute('aria-expanded', 'true');
        await tabTo(user, more, true);
        await user.keyboard('{Escape}');
        expect(history).toHaveAttribute('aria-expanded', 'false');
        expect(more).toHaveAttribute('aria-expanded', 'true');
    });

    it.each([375, 1440])('dismisses Export before an older gap menu (%i px)', async (width) => {
        viewport(width, width === 375);
        const user = userEvent.setup();
        await openNotebook();
        const gap = screen.getAllByLabelText('editor.notebook.addCell').at(-1)!;
        const trigger = button('export');
        await user.click(gap);
        // Keyboard activation does not send an outside mousedown to the older menu.
        for (let i = 0; i < 50 && document.activeElement !== trigger; i++)
            await user.tab({shift: true});
        expect(trigger).toHaveFocus();
        await user.keyboard('{Enter}');
        const html = button('exportHtml');
        for (let i = 0; i < 5 && document.activeElement !== html; i++) await user.tab();
        expect(html).toHaveFocus();
        expect(gap).toHaveAttribute('aria-expanded', 'true');
        await user.keyboard('{Escape}');
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(trigger).toHaveFocus();
        expect(gap).toHaveAttribute('aria-expanded', 'true');
        await user.keyboard('{Escape}');
        expect(gap).toHaveAttribute('aria-expanded', 'false');
        expect(gap).toHaveFocus();
    });

    it.each(
        [375, 1440].flatMap((width) => ['touch', 'compatibility'].map((click) => ({width, click}))),
    )(
        'preserves Stop on error and skips the tail write after a menu swipe ($width px, $click click)',
        async ({width, click}) => {
            viewport(width, width === 375);
            const missing = 'SELECT n FROM missing';
            const {cells} = await openNotebook(undefined, [
                {...readCell, content: missing},
                insertCell,
            ]);
            const table = scratchTable();
            if (width > 375) tap(button('history.title'));
            const trigger = screen.getAllByTitle('editor.notebook.moreActions')[0];
            tap(trigger);
            const stop = button('stopOnError');
            const drift = (distance: number) => {
                const start = {pointerType: 'touch', pointerId: 12, clientX: 101, clientY: 220};
                const end = {...start, clientX: start.clientX + distance};
                fireEvent.pointerDown(stop, start);
                fireEvent.pointerMove(stop, end);
                fireEvent.pointerUp(stop, end);
                if (click === 'compatibility') return fireEvent.click(stop, {detail: 1});
                return fireEvent(
                    stop,
                    new PointerEvent('click', {...end, bubbles: true, cancelable: true, detail: 1}),
                );
            };
            await flushAllPendingSaves();
            client.call.mockClear();
            expect(drift(8)).toBe(true);
            expect(stop).toHaveAttribute('aria-pressed', 'true');
            await flushAllPendingSaves();
            expect(saves()).toHaveLength(1);
            expect(JSON.parse(saves()[0][1].content).stopOnError).toBe(true);
            const activated = drift(9);
            await flushAllPendingSaves();
            const pressed = stop.getAttribute('aria-pressed');
            escape();
            expect(trigger).toHaveFocus();
            await act(async () => tap(button('runAll')));
            expect(cells()[0].error).toContain(missing);
            expect(table()).toEqual({queries: [missing], rows: [41]});
            expect(activated).toBe(false);
            expect(pressed).toBe('true');
            expect(saves()).toHaveLength(1);
        },
    );

    it.each([
        ['addCell', 'sqlCell'],
        ['export', 'exportHtml'],
    ])('suppresses a compatibility click after moving away and back in %s', async (menu, item) => {
        viewport(375, true);
        const {cells} = await openNotebook();
        const trigger = screen.getAllByLabelText(`editor.notebook.${menu}`)[0];
        tap(trigger);
        const action = button(item);
        await flushAllPendingSaves();
        client.call.mockClear();
        const start = {pointerType: 'touch', pointerId: 3, clientY: 50};
        fireEvent.pointerDown(action, start);
        fireEvent.pointerMove(action, {...start, clientY: 62});
        fireEvent.pointerUp(action, start);
        fireEvent.click(action, {detail: 1});
        await flushAllPendingSaves();
        expect(cells()).toHaveLength(2);
        expect(trigger).toHaveAttribute('aria-expanded', 'true');
        expect(saves()).toEqual([]);
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('keeps a touch-opened More trigger mounted during mouse interaction on a wide screen', async () => {
        viewport(1200, false);
        const user = userEvent.setup();
        await openNotebook();
        tap(button('history.title'));
        const trigger = screen.getAllByTitle('editor.notebook.moreActions')[0];
        tap(trigger);
        const stop = button('stopOnError');
        await user.click(stop);
        expect(stop).toHaveAttribute('aria-pressed', 'true');
        expect(trigger).toBeVisible();
        expect(trigger).toHaveAttribute('aria-expanded', 'true');
        await user.keyboard('{Escape}');
        expect(trigger).toHaveFocus();
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
    });

    it('restores the history trigger for explicit dismissal and timeline jumps only', async () => {
        viewport(375, true);
        const user = userEvent.setup();
        await openNotebook();
        fireEvent.change(notes(), {target: {value: '# Changed'}});
        const history = button('history.title');
        await user.click(history);
        await user.click(screen.getByLabelText('common.close'));
        expect(history).toHaveFocus();
        await user.click(history);
        await user.click(screen.getByText('editor.notebook.history.change.initial'));
        expect(history).toHaveFocus();
        expect(notes()).toHaveValue('# Notes');
        await user.click(history);
        fireEvent.mouseDown(sql());
        expect(history).toHaveAttribute('aria-expanded', 'false');
        expect(history).not.toHaveFocus();
    });

    it('restores only the owning cell history trigger on Escape inside the panel', async () => {
        viewport(375, true);
        const user = userEvent.setup();
        await openNotebook(undefined, [readCell, {...readCell, id: 'second'}]);
        const trigger = screen.getAllByTitle('editor.notebook.executionHistory')[1];
        await user.click(trigger);
        const close = screen.getByLabelText('common.close');
        close.focus();
        await user.keyboard('{Escape}');
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(trigger).toHaveFocus();
        await user.click(trigger);
        const editor = screen.getAllByLabelText('SQL buffer')[1];
        await user.click(editor);
        await user.keyboard('{Escape}');
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        expect(editor).toHaveFocus();
    });

    it('acknowledges only a completed write, including a retry after rejection', async () => {
        viewport(320, true);
        await openNotebook();
        client.call.mockRejectedValueOnce(new Error('disk full'));
        fireEvent.change(sql(), {target: {value: 'SELECT 456'}});
        await saveFromToolbar();
        expect(showAlert).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('disk full'), {
            kind: 'error',
        });
        showAlert.mockClear();
        const write = Promise.withResolvers<void>();
        client.call.mockReturnValueOnce(write.promise);
        await saveFromToolbar();
        expect(saves()).toHaveLength(2);
        expect(JSON.parse(saves()[1][1].content).cells[0].content).toBe('SELECT 456');
        expect(showAlert).not.toHaveBeenCalled();
        await act(async () => write.resolve());
        expect(showAlert).toHaveBeenCalledExactlyOnceWith('editor.notebook.saved', {kind: 'info'});
    });

    it('keeps new and typed rows separate from applied parameters through panels and rotation', async () => {
        const rotate = viewport(320, true);
        const applied: NotebookParam[] = [{name: 'n', type: 'number', value: '7'}];
        const {notebookId} = await openNotebook(applied);
        const existing = () =>
            within(screen.getByRole('group', {name: '@n'})).getByLabelText(
                'editor.notebook.params.value',
            );
        tap(button('parameters'));
        fireEvent.change(existing(), {target: {value: '9'}});
        fireEvent.change(paramName(), {target: {value: 'quantity'}});
        fireEvent.change(paramValue(), {target: {value: '987'}});
        tap(button('history.title'));
        tap(button('outline'));
        tap(button('parameters'));
        const expectDrafts = () => {
            expect(existing()).toHaveValue('9');
            expect(paramName()).toHaveValue('quantity');
            expect(paramValue()).toHaveValue('987');
            expect(getNotebookState(notebookId)?.params).toEqual(applied);
        };
        expectDrafts();
        rotate(1200);
        expectDrafts();
        rotate(320);
        expectDrafts();
        fireEvent.change(sql(), {target: {value: 'SELECT @n, @quantity'}});
        tap(button('runCell'));
        await screen.findByText('notebook output');
        expect(client.call).toHaveBeenCalledWith(
            'execute_query',
            expect.objectContaining({query: 'SELECT 7, @quantity'}),
        );
        await saveFromToolbar();
        expect(JSON.parse(saves().at(-1)![1].content).params).toEqual(applied);
        tap(button('addParameter'));
        expect(getNotebookState(notebookId)?.params).toEqual([
            ...applied,
            {name: 'quantity', value: '987'},
        ]);
        expect(existing()).toHaveValue('9');
        expect(paramName()).toHaveValue('');
        expect(paramValue()).toHaveValue('');
        fireEvent.change(paramName(), {target: {value: 'bad name'}});
        tap(button('addParameter'));
        rotate(1200);
        expect(screen.getByText('editor.notebook.invalidParamName')).toBeVisible();
        tap(button('params.discard'));
        expect(existing()).toHaveValue('7');
        expect(paramName()).toHaveValue('');
        expect(screen.queryByText('editor.notebook.invalidParamName')).toBeNull();
    });

    it('keeps a partially entered first parameter across wide to narrow to wide', async () => {
        const rotate = viewport(1200, true);
        await openNotebook();
        tap(button('parameters'));
        fireEvent.change(paramValue(), {target: {value: ' 987 '}});
        rotate(320);
        tap(button('parameters'));
        expect(paramValue()).toHaveValue(' 987 ');
        fireEvent.change(paramName(), {target: {value: 'quantity'}});
        escape();
        rotate(1200);
        expect(paramName()).toHaveValue('quantity');
        expect(paramValue()).toHaveValue(' 987 ');
    });

    it.each(['parameters', 'outline'])(
        'focuses %s on explicit open but not on rotation',
        async (panel) => {
            const rotate = viewport(320, true);
            await openNotebook();
            tap(button(panel));
            expect(screen.getByRole('button', {name: 'common.close'})).toHaveFocus();
            const editor = notes();
            editor.focus();
            fireEvent.change(editor, {target: {value: '# Portrait'}});
            for (const width of [1024, 320]) {
                rotate(width);
                expect(notes()).toBe(editor);
                expect(editor).toHaveValue('# Portrait');
                expect(editor).toHaveFocus();
            }
            escape();
            expect(button(panel)).toHaveFocus();
        },
    );

    it('fits the visual viewport without replacing the editor or treating a swipe as a tap', async () => {
        viewport(320, true);
        const keyboard = Object.assign(new EventTarget(), {
            height: window.innerHeight,
            offsetTop: 0,
            scale: 1,
        });
        vi.stubGlobal('visualViewport', keyboard);
        const {container} = await openNotebook();
        const surface = container.querySelector<HTMLElement>('.notebook')!;
        const editor = sql();
        editor.focus();
        keyboard.height = 310;
        keyboard.offsetTop = 20;
        keyboard.dispatchEvent(new Event('resize'));
        expect(surface.style.getPropertyValue('--notebook-height')).toBe('330px');
        expect(editor).toHaveFocus();
        keyboard.height = window.innerHeight;
        keyboard.dispatchEvent(new Event('resize'));
        expect(surface.style.getPropertyValue('--notebook-height')).toBe('');
        expect(sql()).toBe(editor);
        const trigger = button('export');
        const touch = {pointerType: 'touch', pointerId: 2, clientX: 40};
        fireEvent.pointerDown(trigger, {...touch, clientY: 45});
        fireEvent.pointerUp(trigger, {...touch, clientY: 5});
        fireEvent.click(trigger, {detail: 1});
        expect(trigger).toHaveAttribute('aria-expanded', 'false');
        tap(trigger);
        expect(button('exportHtml')).toBeVisible();
        escape();
        expect(trigger).toHaveFocus();
    });

    it('keeps a pending query alive while changing width, closing parameters and opening history', async () => {
        const resize = viewport(360, false);
        const {cells, updateTab} = await openNotebook();
        const pending = Promise.withResolvers<QueryResult>();
        client.call.mockReturnValueOnce(pending.promise);
        const editor = sql();
        tap(button('runAll'));
        await waitFor(() =>
            expect(client.call).toHaveBeenCalledWith('execute_query', expect.anything()),
        );
        tap(button('parameters'));
        escape();
        expect(button('parameters')).toHaveFocus();
        tap(button('history.title'));
        resize(1200);
        expect(button('runCell')).toBeDisabled();
        expect(cells()[0].isLoading).toBe(true);
        expect(updateTab).toHaveBeenLastCalledWith('tab', {isLoading: true});
        resize(320);
        await act(async () => pending.resolve(result));
        expect(sql()).toBe(editor);
        expect(screen.getByText('notebook output')).toBeVisible();
        expect(button('runAll')).toBeEnabled();
        expect(updateTab).toHaveBeenLastCalledWith('tab', {isLoading: false});
    });

    it.each([320, 1200])(
        'moves without dragging, previews Markdown and confirms deletion at %i px',
        async (width) => {
            const resize = viewport(width, true);
            const {container, cells} = await openNotebook();
            expect(container.querySelector('[draggable=true]')).toBeNull();
            const up = () => screen.getAllByRole('button', {name: 'editor.notebook.moveCellUp'});
            const down = () =>
                screen.getAllByRole('button', {name: 'editor.notebook.moveCellDown'});
            expect(up()[0]).toBeDisabled();
            expect(down()[1]).toBeDisabled();
            const editor = sql();
            tap(down()[0]);
            expect(cells().map((cell) => cell.id)).toEqual(['notes', 'sql']);
            resize(width === 320 ? 1200 : 320);
            expect(
                notes().compareDocumentPosition(sql()) & Node.DOCUMENT_POSITION_FOLLOWING,
            ).toBeTruthy();
            expect(sql()).toBe(editor);
            expect(down()[1]).toBeDisabled();
            tap(up()[1]);
            expect(cells().map((cell) => cell.id)).toEqual(['sql', 'notes']);
            tap(button('togglePreview'));
            expect(screen.getByRole('heading', {name: 'Notes'})).toBeVisible();
            tap(button('togglePreview'));
            expect(notes()).toHaveValue('# Notes');
            tap(screen.getAllByRole('button', {name: 'editor.notebook.moreActions'})[1]);
            tap(button('deleteCell'));
            expect(cells()).toHaveLength(2);
            expect(screen.getByRole('button', {name: 'common.cancel'})).toHaveFocus();
            escape();
            expect(cells()).toHaveLength(2);
            tap(button('deleteCell'));
            tap(within(screen.getByRole('dialog')).getByRole('button', {name: 'common.delete'}));
            expect(cells().map((cell) => cell.id)).toEqual(['notes']);
            tap(screen.getAllByRole('button', {name: 'editor.notebook.addCell'})[1]);
            tap(button('addSqlCell'));
            expect(cells().map((cell) => cell.type)).toEqual(['sql', 'markdown']);
        },
    );

    it.each([
        ['addCell', 'sqlCell'],
        ['export', 'exportHtml'],
        ['moreActions', 'common.save'],
        ['gap', 'addSqlCell'],
        ['deleteCell', 'common.delete'],
        ['clearOutputs', 'clearOutputs'],
        ['history.title', 'common.close'],
        ['executionHistory', 'common.close'],
    ])('retires %s on Ctrl+Tab without writing either document', async (action, item) => {
        viewport(320, true);
        const {a, b, switchTo, settle} = await openPair(false, [
            {...readCell, error: 'prior output'},
        ]);
        const editor = sql();
        const trigger = (name: string, index = 0) =>
            screen.getAllByRole('button', {name: `editor.notebook.${name}`})[index];
        if (action === 'deleteCell' || action === 'clearOutputs') {
            tap(trigger('moreActions', action === 'deleteCell' ? 1 : 0));
            tap(button(action));
        } else if (action === 'gap') tap(trigger('addCell', 1));
        else tap(trigger(action));
        const oldAction = screen.getByRole('button', {
            name: item.startsWith('common.') ? item : `editor.notebook.${item}`,
        });
        expect(oldAction).toBeVisible();
        await switchTo(b);
        // A portal left in the foreground can still mutate the hidden notebook.
        if (oldAction.isConnected && !oldAction.closest('.notebook')) tap(oldAction);
        await settle();
        expect(saves()).toEqual([]);
        expect(downloadFile).not.toHaveBeenCalled();
        expect(showAlert).not.toHaveBeenCalled();
        expect(getNotebookState(a.notebookId)?.cells).toMatchObject([
            {content: 'SELECT 1', error: 'prior output'},
        ]);
        expect(getNotebookState(b.notebookId)?.cells).toMatchObject([{content: 'SELECT 2'}]);
        expect(oldAction).not.toBeInTheDocument();
        expect(fireEvent.keyDown(window, {key: 'Escape'})).toBe(true);
        await switchTo(a);
        expect(sql()).toBe(editor);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.queryByRole('button', {name: 'common.close'})).toBeNull();
        expect(
            screen.queryByRole('button', {name: 'editor.notebook.moreActions', expanded: true}),
        ).toBeNull();
    });

    it.each([
        [1200, false, false],
        [1200, true, false],
        [320, true, true],
    ] as const)(
        'revokes Delete at %i px, coarse %s, replacement %s',
        async (width, coarse, replace) => {
            viewport(width, coarse);
            const {a, b, switchTo, settle} = await openPair(replace);
            const requestDelete = () => {
                if (coarse)
                    tap(screen.getAllByRole('button', {name: 'editor.notebook.moreActions'})[1]);
                tap(button('deleteCell'));
                expect(screen.getByRole('button', {name: 'common.cancel'})).toHaveFocus();
            };
            requestDelete();
            await switchTo(b);
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(fireEvent.keyDown(window, {key: 'Escape'})).toBe(true);
            await switchTo(a);
            expect(screen.queryByRole('dialog')).toBeNull();
            await settle();
            // Changing the notebook id schedules a normal title sync.
            expect(saves()).toHaveLength(replace ? 2 : 0);
            for (const [, write] of saves())
                expect(JSON.parse(write.content).cells).toHaveLength(1);
            requestDelete();
            escape();
            expect(getNotebookState(a.notebookId)?.cells).toHaveLength(1);
            expect(getNotebookState(b.notebookId)?.cells).toHaveLength(1);
            client.call.mockClear();
            tap(button('deleteCell'));
            tap(screen.getByRole('button', {name: 'common.delete'}));
            await settle();
            expect(saves()).toHaveLength(1);
            expect(saves()[0][1].notebookId).toBe(a.notebookId);
            expect(JSON.parse(saves()[0][1].content).cells).toEqual([]);
            expect(getNotebookState(b.notebookId)?.cells[0].content).toBe('SELECT 2');
        },
    );

    it('retires menus, history and pending Clear when replacing the document in one tab', async () => {
        viewport(320, true);
        const {a, b, switchTo, settle} = await openPair(true, [
            {...readCell, error: 'prior output'},
        ]);
        const menu = () => screen.getAllByRole('button', {name: 'editor.notebook.moreActions'})[0];
        tap(menu());
        tap(button('clearOutputs'));
        expect(screen.getByRole('dialog')).toBeVisible();
        await switchTo(b);
        expect(screen.queryByRole('dialog')).toBeNull();
        tap(button('executionHistory'));
        tap(button('history.title'));
        tap(menu());
        expect(screen.getByRole('button', {name: 'common.save'})).toBeVisible();
        await switchTo(a);
        expect(screen.queryByRole('button', {name: 'common.save'})).toBeNull();
        expect(screen.queryByRole('region')).toBeNull();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(fireEvent.keyDown(window, {key: 'Escape'})).toBe(true);
        await settle();
        expect(getNotebookState(a.notebookId)?.cells[0].error).toBe('prior output');
        for (const [, write] of saves()) {
            const stored = JSON.parse(write.content);
            expect(stored.cells[0].content).toBe(
                write.notebookId === a.notebookId ? 'SELECT 1' : 'SELECT 2',
            );
        }
    });

    it('keeps an in-flight read but never authorizes a hidden confirmation', async () => {
        viewport(320, true);
        const {a, b, switchTo} = await openPair();
        const pending = Promise.withResolvers<QueryResult>();
        client.call.mockReturnValueOnce(pending.promise);
        const editor = sql();
        await act(async () => tap(button('runCell')));
        await switchTo(b);
        expect(queries()).toEqual(['SELECT 1']);
        await act(async () => pending.resolve(result));
        expect(getNotebookState(a.notebookId)?.cells[0].result).toEqual(result);
        await switchTo(a);
        expect(sql()).toBe(editor);
        expect(screen.getByText('notebook output')).toBeVisible();
        fireEvent.change(sql(), {target: {value: 'DELETE FROM scratch'}});
        await act(async () => tap(button('runCell')));
        expect(screen.getByRole('dialog')).toBeVisible();
        await switchTo(b);
        expect(screen.queryByRole('dialog')).toBeNull();
        await act(() => vi.advanceTimersByTimeAsync(300));
        expect(getNotebookState(a.notebookId)?.cells[0].isLoading).toBe(false);
        expect(queries()).toEqual(['SELECT 1']);
        expect(isNotebookRunActive(a.notebookId)).toBe(false);
        await switchTo(a);
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(button('runCell')).toBeEnabled();
    });

    describe('exclusive notebook confirmations', () => {
        const draft: NotebookCell = {id: 'draft', type: 'markdown', content: '# Keep'};
        const runShortcut = '{Control>}{Shift>}{Enter}{/Shift}{/Control}';
        const cases = [320, 375, 1200].flatMap((width) =>
            [false, true].map((delay) => ({width, delay})),
        );

        async function setup(width: number, delay: boolean, initial: NotebookCell[]) {
            const coarse = width < 768;
            viewport(width, coarse);
            settings.safetyConfirmationDelayEnabled = delay;
            const user = userEvent.setup();
            const {cells, notebookId} = await openNotebook(undefined, initial);
            await act(() => flushAllPendingSaves());
            client.call.mockClear();
            if (coarse) {
                const more = screen.getAllByLabelText('editor.notebook.moreActions');
                await user.click(more[1]);
                await user.click(more.at(-1)!);
            }
            const remove = screen.getAllByTitle('editor.notebook.deleteCell').at(-1)!;
            const run = button('runAll');
            const unchanged = async () => {
                await act(() => flushAllPendingSaves());
                expect(saves()).toEqual([]);
                expect(cells().map(({id}) => id)).toEqual(initial.map(({id}) => id));
                expect(cells().at(-1)?.content).toBe(draft.content);
            };
            return {user, remove, run, notebookId, unchanged, cells};
        }

        it.each(cases)(
            'blocks execution while deleting ($width px, countdown $delay)',
            async ({width, delay}) => {
                const {user, remove, run, notebookId, unchanged, cells} = await setup(
                    width,
                    delay,
                    [deleteCell, draft],
                );
                await user.click(remove);
                const cancel = screen.getByRole('button', {name: 'common.cancel'});
                expect(cancel).toHaveFocus();
                await user.keyboard(runShortcut);
                await unchanged();
                expect(screen.getByRole('dialog')).toHaveAccessibleName(
                    'editor.notebook.deleteCell',
                );
                expect(cancel).toHaveFocus();
                expect(isNotebookRunActive(notebookId)).toBe(false);
                expect(run).toBeDisabled();
                expect(button('runCell')).toBeDisabled();
                expect(button('execution.runAffected')).toBeDisabled();
                await user.tab();
                const confirm = screen.getByRole('button', {name: 'common.delete'});
                expect(confirm).toHaveFocus();
                await user.keyboard(
                    '{Meta>}{Shift>}{Enter}{/Shift}{/Meta}{Control>}{Enter}{/Control}',
                );
                expect(confirm).toHaveFocus();
                await user.tab({shift: true});
                expect(cancel).toHaveFocus();
                await user.keyboard('{Escape}');
                expect(remove).toHaveFocus();
                expect(queries()).toEqual([]);
                await unchanged();
                await user.keyboard(runShortcut);
                expect(screen.getByRole('dialog')).toHaveAccessibleName(
                    'editor.dangerousQueryTitle',
                );
                await user.keyboard('{Escape}');
                expect(remove).toHaveFocus();
                expect(run).toBeEnabled();
                expect(isNotebookRunActive(notebookId)).toBe(false);
                await unchanged();
                await user.click(remove);
                await user.tab();
                await user.keyboard('{Enter}');
                await act(() => flushAllPendingSaves());
                expect(cells().map(({id}) => id)).toEqual(['delete']);
                expect(saves()).toHaveLength(1);
                expect(JSON.parse(saves()[0][1].content).cells).toMatchObject([deleteCell]);
            },
        );

        it.each(cases)(
            'gives only SQL the keyboard after a slow read ($width px, countdown $delay)',
            async ({width, delay}) => {
                const {user, remove, run, notebookId, unchanged} = await setup(width, delay, [
                    readCell,
                    deleteCell,
                    draft,
                ]);
                const pending = Promise.withResolvers<QueryResult>();
                client.call.mockReturnValueOnce(pending.promise);
                await user.click(run);
                expect(queries()).toEqual([readCell.content]);
                await user.click(remove);
                expect(remove).toBeDisabled();
                expect(screen.queryByRole('dialog')).toBeNull();
                await act(async () => pending.resolve(result));
                const prompt = screen.getByRole('dialog', {name: 'editor.dangerousQueryTitle'});
                await user.tab();
                expect(remove).toBeDisabled();
                expect(screen.getByRole('dialog')).toBe(prompt);
                const confirm = within(prompt).getByRole('button', {
                    name: /editor.dangerousQueryConfirm/,
                });
                if (delay) {
                    expect(confirm).toBeDisabled();
                    expect(within(prompt).getByLabelText('common.close')).toHaveFocus();
                } else {
                    expect(confirm).toHaveFocus();
                }
                await user.keyboard(runShortcut);
                await user.tab({shift: true});
                expect(within(prompt).getByRole('button', {name: 'common.cancel'})).toHaveFocus();
                expect(isNotebookRunActive(notebookId)).toBe(true);
                expect(queries()).toEqual([readCell.content]);
                await user.keyboard('{Enter}');
                expect(screen.queryByRole('dialog')).toBeNull();
                expect(run).toBeEnabled();
                expect(run).toHaveFocus();
                expect(remove).toBeEnabled();
                expect(isNotebookRunActive(notebookId)).toBe(false);
                expect(queries()).toEqual([readCell.content]);
                await unchanged();
            },
        );

        it.each(cases)(
            'revokes a stale deletion during preflight ($width px, countdown $delay)',
            async ({width, delay}) => {
                const {user, remove, run, notebookId, unchanged} = await setup(width, delay, [
                    readCell,
                    deleteCell,
                    draft,
                ]);
                const table = scratchTable();
                const pending = Promise.withResolvers<QueryResult>();
                client.call.mockReturnValueOnce(pending.promise);
                // Force the stale request between starting Run All and publishing its busy state.
                const unregister = registerPendingEditorFlush(() => {
                    unregister();
                    flushSync(() => remove.click());
                    expect(screen.getByRole('button', {name: 'common.cancel'})).toHaveFocus();
                });
                try {
                    await user.click(run);
                } finally {
                    unregister();
                }
                expect(queries()).toEqual([readCell.content]);
                expect(screen.queryByRole('dialog')).toBeNull();
                await act(async () => pending.resolve(result));
                const prompt = screen.getByRole('dialog');
                expect(prompt).toHaveAccessibleName('editor.dangerousQueryTitle');
                expect(within(prompt).getByRole('button', {name: 'common.cancel'})).toHaveFocus();
                await user.tab({shift: true});
                await user.tab({shift: true});
                expect(table()).toEqual({queries: [readCell.content], rows: [41]});
                if (delay) {
                    expect(
                        within(prompt).getByRole('button', {name: 'common.cancel'}),
                    ).toHaveFocus();
                    await user.keyboard('{Escape}');
                    expect(table()).toEqual({queries: [readCell.content], rows: [41]});
                } else {
                    expect(
                        within(prompt).getByRole('button', {name: 'editor.dangerousQueryConfirm'}),
                    ).toHaveFocus();
                    await user.keyboard('{Enter}');
                    expect(table()).toEqual({
                        queries: [readCell.content, deleteCell.content],
                        rows: [],
                    });
                }
                expect(screen.queryByRole('dialog')).toBeNull();
                expect(isNotebookRunActive(notebookId)).toBe(false);
                expect(run).toHaveFocus();
                await unchanged();
            },
        );
    });

    describe('Run All confirmations', () => {
        const run = () => act(async () => tap(button('runAll')));
        const confirm = () =>
            act(async () =>
                tap(screen.getByRole('button', {name: 'editor.dangerousQueryConfirm'})),
            );

        it.each([
            [375, true],
            [1200, true],
            [1200, false],
        ] as const)(
            'stops at an unanswered prompt during Ctrl+Tab preview (%i px, coarse %s)',
            async (width, coarse) => {
                viewport(width, coarse);
                const {a, preview, switchTo} = await openPair(false, [deleteCell, insertCell]);
                const table = scratchTable();
                await run();
                expect(
                    within(screen.getByRole('dialog')).getByText(deleteCell.content),
                ).toBeVisible();
                expect(table()).toEqual({queries: [], rows: [41]});
                await preview();
                // Ctrl is still down and the switcher is the only remaining dialog.
                expect(sql()).toHaveValue('SELECT 2');
                expect(screen.getByRole('dialog')).toHaveAccessibleName('editor.tabSwitcher.title');
                expect(table()).toEqual({queries: [], rows: [41]});
                expect(isNotebookRunActive(a.notebookId)).toBe(false);
                await switchTo(a);
                expect(screen.queryByRole('dialog')).toBeNull();
                expect(screen.queryByText('editor.notebook.execution.guardDenied')).toBeNull();
                expect(button('runAll')).toBeEnabled();
                expect(table()).toEqual({queries: [], rows: [41]});
            },
        );

        it('releases the interrupted run on switching tabs and asks again on a fresh run', async () => {
            viewport(320, true);
            const {a, b, switchTo} = await openPair(false, [deleteCell, insertCell]);
            const table = scratchTable();
            await run();
            expect(screen.getByRole('dialog')).toBeVisible();
            await switchTo(b);
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(table()).toEqual({queries: [], rows: [41]});
            expect(getNotebookState(a.notebookId)?.cells.some((cell) => cell.isLoading)).toBe(
                false,
            );
            expect(isNotebookRunActive(a.notebookId)).toBe(false);
            await switchTo(a);
            await run();
            expect(table()).toEqual({queries: [], rows: [41]});
            await confirm();
            expect(table()).toEqual({
                queries: [deleteCell.content, insertCell.content],
                rows: [42],
            });
            expect(
                getNotebookState(a.notebookId)?.cells.map((cell) => cell.result?.affected_rows),
            ).toEqual([1, 1]);
            expect(button('runAll')).toBeEnabled();
        });

        it('keeps a delayed read but stops when its next cell needs confirmation in the background', async () => {
            viewport(320, true);
            const {a, b, switchTo} = await openPair(false, [readCell, deleteCell, insertCell]);
            const table = scratchTable();
            const pending = Promise.withResolvers<QueryResult>();
            client.call.mockReturnValueOnce(pending.promise);
            await run();
            expect(queries()).toEqual(['SELECT 1']);
            await switchTo(b);
            await act(async () => pending.resolve(result));
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(table()).toEqual({queries: ['SELECT 1'], rows: [41]});
            expect(isNotebookRunActive(a.notebookId)).toBe(false);
            await switchTo(a);
            expect(screen.getByText('notebook output')).toBeVisible();
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(button('runAll')).toBeEnabled();
        });

        it('leaves the foreground confirmation alone when a background guard arrives', async () => {
            viewport(1200, false);
            const {a, b, switchTo} = await openPair(false, [readCell, deleteCell, insertCell]);
            const table = scratchTable();
            fireEvent.click(button('stopOnError'));
            const pending = Promise.withResolvers<QueryResult>();
            client.call.mockReturnValueOnce(pending.promise);
            await run();
            await switchTo(b);
            const update = 'UPDATE scratch SET n = 43';
            fireEvent.change(sql(), {target: {value: update}});
            await run();
            const prompt = screen.getByRole('dialog');
            expect(within(prompt).getByText(update)).toBeVisible();
            await act(async () => pending.resolve(result));
            expect(screen.getByRole('dialog')).toBe(prompt);
            expect(isNotebookRunActive(a.notebookId)).toBe(false);
            expect(isNotebookRunActive(b.notebookId)).toBe(true);
            expect(table()).toEqual({queries: ['SELECT 1'], rows: [41]});
            await confirm();
            expect(table()).toEqual({queries: ['SELECT 1', update], rows: [43]});
            await switchTo(a);
            expect(screen.queryByText('editor.notebook.execution.guardDenied')).toBeNull();
        });

        it('continues an ordinary read plan in the background without a prompt', async () => {
            viewport(320, true);
            const {a, b, switchTo} = await openPair(false, [
                readCell,
                {type: 'sql', id: 'next', content: 'SELECT 3'},
            ]);
            const pending = Promise.withResolvers<QueryResult>();
            client.call.mockReturnValueOnce(pending.promise);
            await run();
            await switchTo(b);
            await act(async () => pending.resolve(result));
            expect(queries()).toEqual(['SELECT 1', 'SELECT 3']);
            expect(getNotebookState(a.notebookId)?.cells.map((cell) => cell.result)).toEqual([
                result,
                result,
            ]);
            expect(getNotebookState(b.notebookId)?.cells[0].result).toBeFalsy();
        });

        it.each([false, true])(
            'honors explicit cancellation with Stop on Error %s',
            async (stop) => {
                viewport(1200, false);
                const {a} = await openPair(false, [deleteCell, insertCell]);
                const table = scratchTable();
                if (stop) fireEvent.click(button('stopOnError'));
                expect(button('stopOnError')).toHaveAttribute('aria-pressed', String(stop));
                await run();
                await act(async () => tap(screen.getByRole('button', {name: 'common.cancel'})));
                expect(table()).toEqual(
                    stop
                        ? {queries: [], rows: [41]}
                        : {queries: [insertCell.content], rows: [41, 42]},
                );
                expect(screen.getByText('editor.notebook.execution.guardDenied')).toBeVisible();
                expect(isNotebookRunActive(a.notebookId)).toBe(false);
            },
        );

        it('does not carry an unanswered plan into a replacement document with the same cell id', async () => {
            viewport(320, true);
            const {a, b, switchTo, settle} = await openPair(true, [
                {...deleteCell, id: 'sql'},
                insertCell,
            ]);
            const table = scratchTable();
            await run();
            expect(screen.getByRole('dialog')).toBeVisible();
            await switchTo(b);
            await settle();
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(isNotebookRunActive(a.notebookId)).toBe(false);
            expect(table()).toEqual({queries: [], rows: [41]});
            const replacement = 'DELETE FROM scratch WHERE n = 41';
            fireEvent.change(sql(), {target: {value: replacement}});
            await run();
            expect(table()).toEqual({queries: [replacement], rows: []});
            expect(getNotebookState(b.notebookId)?.cells[0].result?.affected_rows).toBe(1);
        });
    });

    it.each(['parameters', 'outline', 'moreActions'])(
        'cancels a rename before closing %s and only persists Enter or blur',
        async (outer) => {
            const rotate = viewport(320, true);
            vi.useFakeTimers();
            const {cells} = await openNotebook();
            const settle = () => act(() => vi.advanceTimersByTimeAsync(1500));
            await settle();
            client.call.mockClear();
            const control = () =>
                screen.getAllByRole('button', {name: `editor.notebook.${outer}`})[
                    outer === 'moreActions' ? 1 : 0
                ];
            tap(control());
            const edit = (value: string) => {
                tap(screen.getAllByTitle('editor.notebook.editCellName')[0]);
                const input = screen.getByLabelText('editor.notebook.editCellName');
                expect(input).toHaveFocus();
                fireEvent.change(input, {target: {value}});
                return input;
            };
            edit('unwanted');
            escape();
            await settle();
            expect(saves()).toEqual([]);
            expect(cells()[0].name).toBeUndefined();
            expect(control()).toHaveAttribute('aria-expanded', 'true');
            fireEvent.keyDown(edit(' Original '), {key: 'Enter'});
            await settle();
            expect(JSON.parse(saves()[0][1].content).cells[0].name).toBe('Original');
            edit('unwanted again');
            rotate(1200);
            rotate(320);
            escape();
            await settle();
            expect(saves()).toHaveLength(1);
            expect(cells()[0].name).toBe('Original');
            expect(screen.getAllByTitle('editor.notebook.editCellName')[0]).toHaveTextContent(
                'Original',
            );
            expect(control()).toHaveAttribute('aria-expanded', 'true');
            edit('Blurred');
            const editor = sql();
            act(() => editor.focus());
            await settle();
            expect(saves()).toHaveLength(2);
            expect(JSON.parse(saves()[1][1].content).cells[0].name).toBe('Blurred');
            escape();
            expect(control()).toHaveFocus();
        },
    );

    it('lets the outline filter and a nested picker take Escape before their panel', async () => {
        viewport(320, true);
        await openNotebook([{name: 'n', value: '7', type: 'number'}]);
        tap(button('outline'));
        const filter = screen.getByLabelText('editor.notebook.filterOutline');
        filter.focus();
        fireEvent.change(filter, {target: {value: 'filter'}});
        escape();
        expect(filter).toHaveFocus();
        expect(filter).toHaveValue('');
        escape();
        expect(button('outline')).toHaveFocus();
        tap(button('parameters'));
        tap(screen.getByLabelText('editor.notebook.params.type'));
        expect(screen.getByRole('listbox')).toBeVisible();
        escape();
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(paramName()).toBeVisible();
        escape();
        expect(button('parameters')).toHaveFocus();
    });

    it('gives a touch menu or confirmation the first Escape, including after rotation', async () => {
        const rotate = viewport(320, false);
        await openNotebook();
        tap(button('parameters'));
        const more = () => screen.getAllByRole('button', {name: 'editor.notebook.moreActions'})[1];
        tap(more());
        tap(screen.getAllByRole('button', {name: 'editor.notebook.addCell'})[1]);
        expect(button('addSqlCell')).toBeVisible();
        escape();
        expect(more()).toHaveAttribute('aria-expanded', 'true');
        expect(paramName()).toBeVisible();
        tap(button('deleteCell'));
        expect(screen.getByRole('button', {name: 'common.cancel'})).toHaveFocus();
        rotate(1200);
        rotate(320);
        escape();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(more()).toHaveAttribute('aria-expanded', 'true');
        expect(paramName()).toBeVisible();
    });

    it('lets a focused filter take Escape before the inline cell actions', async () => {
        viewport(320, true);
        await openNotebook();
        const more = screen.getAllByRole('button', {name: 'editor.notebook.moreActions'})[1];
        tap(more);
        tap(button('outline'));
        const filter = screen.getByLabelText('editor.notebook.filterOutline');
        filter.focus();
        fireEvent.change(filter, {target: {value: 'notes'}});
        escape();
        expect(filter).toHaveFocus();
        expect(filter).toHaveValue('');
        expect(more).toHaveAttribute('aria-expanded', 'true');
        escape();
        expect(button('outline')).toHaveFocus();
        escape();
        expect(more).toHaveFocus();
    });

    it('cancels keyboard rename without blurring into an open menu', async () => {
        viewport(320, true);
        const {cells} = await openNotebook();
        tap(button('export'));
        // Keyboard activation does not generate an outside mousedown.
        const name = screen.getAllByTitle('editor.notebook.editCellName')[0];
        name.focus();
        fireEvent.click(name);
        const input = screen.getByLabelText('editor.notebook.editCellName');
        fireEvent.change(input, {target: {value: 'unwanted'}});
        escape();
        expect(cells()[0].name).toBeUndefined();
        expect(button('exportHtml')).toBeVisible();
        escape();
        expect(button('export')).toHaveFocus();
    });

    it('keeps one unfinished row while switching between the two parameter forms', async () => {
        viewport(1200, false);
        const {notebookId} = await openNotebook();
        fireEvent.click(button('parameters'));
        fireEvent.change(paramName(), {target: {value: 'quantity'}});
        fireEvent.click(button('reportMode'));
        expect(paramName()).toHaveValue('quantity');
        fireEvent.change(paramValue(), {target: {value: ' 123 '}});
        fireEvent.click(button('editMode'));
        expect(paramValue()).toHaveValue(' 123 ');
        expect(getNotebookState(notebookId)?.params).toBeUndefined();
    });

    it('keeps additions private to each document, even across rotation and Ctrl+Tab', async () => {
        const rotate = viewport(320, true);
        const {a, b, switchTo, settle} = await openPair();
        const field = (key: string) =>
            screen.getByRole('textbox', {name: `editor.notebook.${key}`});
        tap(button('parameters'));
        fireEvent.change(field('paramName'), {target: {value: 'onlyA'}});
        await switchTo(b);
        expect(fireEvent.keyDown(window, {key: 'Escape'})).toBe(true);
        tap(button('parameters'));
        expect(field('paramName')).toHaveValue('');
        fireEvent.change(field('paramValue'), {target: {value: ' only B '}});
        rotate(1200);
        await switchTo(a);
        expect(field('paramName')).toHaveValue('onlyA');
        expect(field('paramValue')).toHaveValue('');
        await switchTo(b);
        expect(field('paramValue')).toHaveValue(' only B ');
        await settle();
        expect(saves()).toEqual([]);
    });

    it('does not render unrelated SQL editors per keystroke in the new parameter row', async () => {
        viewport(1200, false);
        vi.useFakeTimers();
        const {cells} = await openNotebook(
            undefined,
            Array.from({length: 100}, (_, i) => ({
                type: 'sql',
                id: `sql-${i}`,
                content: `SELECT ${i}`,
            })),
        );
        tap(screen.getByText('editor.notebook.parameters'));
        const editors = screen.getAllByLabelText('SQL buffer');
        expect(editors).toHaveLength(100);
        const nameInput = paramName();
        const valueInput = paramValue();
        const counts = [];
        for (const value of ['q', 'qu', 'qua', 'quan', 'quant']) {
            renderEditor.mockClear();
            fireEvent.change(nameInput, {target: {value}});
            counts.push(renderEditor.mock.calls.length);
            expect(nameInput).toHaveValue(value);
        }
        expect(counts).toEqual([0, 0, 0, 0, 0]);
        renderEditor.mockClear();
        fireEvent.change(valueInput, {target: {value: ' 123 '}});
        expect(renderEditor).not.toHaveBeenCalled();
        expect(screen.getAllByLabelText('SQL buffer').every((el, i) => el === editors[i])).toBe(
            true,
        );
        fireEvent.change(editors[0], {target: {value: 'SELECT 77'}});
        await act(() => vi.advanceTimersByTimeAsync(300));
        expect(cells()[0].content).toBe('SELECT 77');
        expect(renderEditor).toHaveBeenCalled();
        expect(nameInput).toHaveValue('quant');
        expect(valueInput).toHaveValue(' 123 ');
    }, 20000);

    it('preserves desktop drag, Undo and the configured Run All shortcut', async () => {
        viewport(1200, false);
        const {container, cells} = await openNotebook();
        const handles = container.querySelectorAll('[draggable=true]');
        expect(handles).toHaveLength(2);
        const dataTransfer = {setData: vi.fn(), setDragImage: vi.fn()};
        fireEvent.dragStart(handles[1], {dataTransfer});
        fireEvent.drop(handles[0], {dataTransfer});
        expect(cells()[0].id).toBe('notes');
        fireEvent.keyDown(window, {key: 'z', ctrlKey: true});
        expect(cells()[0].id).toBe('sql');
        fireEvent.keyDown(window, {key: 'Enter', ctrlKey: true, shiftKey: true});
        expect(await screen.findByText('notebook output')).toBeVisible();
    });
});
