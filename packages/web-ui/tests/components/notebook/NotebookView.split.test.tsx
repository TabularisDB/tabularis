import {StrictMode} from 'react';
import {flushSync} from 'react-dom';
import {MemoryRouter, useLocation} from 'react-router-dom';
import {act, fireEvent, render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {Editor} from '@/pages/Editor';
import {EditorProvider} from '@/contexts/EditorProvider';
import {PanelDatabaseProvider} from '@/components/layout/PanelDatabaseProvider';
import {SplitPaneLayout} from '@/components/layout/SplitPaneLayout';
import {ConnectionLayoutProvider} from '@/contexts/ConnectionLayoutProvider';
import {useConnectionLayoutContext} from '@/hooks/useConnectionLayoutContext';
import {DatabaseContext, type DatabaseContextType} from '@/contexts/DatabaseContext';
import {ProductionGuardProvider} from '@/contexts/ProductionGuardContext';
import {AlertProvider} from '@/contexts/AlertProvider';
import {KeybindingsProvider} from '@/contexts/KeybindingsProvider';
import {RightSidebarProvider} from '@/contexts/RightSidebarProvider';
import {
    DEFAULT_SETTINGS,
    SettingsContext,
    type SettingsContextType,
} from '@/contexts/SettingsContext';
import {resolveRenderedSplitLayout} from '@/utils/connectionLayout';
import {isNotebookRunActive} from '@/utils/notebookRunAll';
import {
    _resetForTesting,
    createNotebookFromState,
    flushAllPendingSaves,
    getNotebookState,
} from '@/utils/notebookStore';
import {MEDIA_QUERIES} from '@/utils/responsive';
import type {NotebookCell} from '@/types/notebook';
import {createScratchDatabase} from './scratchDatabase';

// These tests mount whole notebooks (two of them in a split) and walk them with
// the keyboard, so a single test takes 2-5 s on an idle machine. The default
// 5 s limit made them fail at random on loaded CI runners.
vi.setConfig({testTimeout: 30_000});

const client = {
    call: vi.fn(),
    callUnmigrated: vi.fn(),
    subscribe: vi.fn().mockResolvedValue(() => {}),
};
const platform = {
    supports: () => false,
    negotiation: {environment: 'browser'},
    subscribeRouteEvent: client.subscribe,
};
vi.mock('lucide-react', () => vi.importActual('lucide-react'));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => platform}));
vi.mock('@/hooks/useDrivers', () => ({useDrivers: () => ({allDrivers: []})}));
vi.mock('@/hooks/useSavedQueries', () => ({useSavedQueries: () => ({saveQuery: vi.fn()})}));
vi.mock('@/hooks/useQueryHistory', () => ({useQueryHistory: () => ({addEntry: vi.fn()})}));
vi.mock('@/hooks/useToast', () => ({useToast: () => ({showToast: vi.fn()})}));
vi.mock('@/hooks/useEditorTheme', () => ({useEditorTheme: () => ({id: 'tabularis-dark'})}));
vi.mock('@/hooks/useSqlAutocompleteRegistration', () => ({
    useSqlAutocompleteRegistration: vi.fn(),
}));
vi.mock('@/components/layout/CommandPaletteScopeBridge', () => ({
    CommandPaletteScopeBridge: () => null,
}));
vi.mock('@/components/ui/LazyMonaco', () => ({
    MonacoEditor: ({defaultValue, value}: {defaultValue: string; value?: string}) =>
        value === undefined ? <textarea defaultValue={defaultValue} /> : <pre>{value}</pre>,
}));

const connection = {driver: 'sqlite', capabilities: {sql_dialect: 'sqlite', identifier_quote: '"'}};
const database = {
    connections: [],
    getConnectionData: () => connection,
    connectionDataMap: {A: connection, B: connection, C: connection},
    materializedViews: [],
} as unknown as DatabaseContextType;

function SplitEditor() {
    const layout = useConnectionLayoutContext();
    const {pathname} = useLocation();
    const split = resolveRenderedSplitLayout({...layout, pathname});
    if (!split && !layout.splitView) {
        return (
            <>
                <button
                    onClick={() => {
                        layout.toggleSelection('A', true);
                        layout.toggleSelection('B', true);
                    }}
                >
                    Select both
                </button>
                <button onClick={() => layout.activateSplit('vertical')}>Split</button>
            </>
        );
    }
    return (
        <>
            <output data-testid="focused">{layout.explorerConnectionId}</output>
            {split ? (
                <>
                    <button onClick={layout.hideSplitView}>Switch to C</button>
                    <SplitPaneLayout {...split} />
                </>
            ) : (
                <PanelDatabaseProvider connectionId="C">
                    <EditorProvider>
                        <Editor />
                    </EditorProvider>
                </PanelDatabaseProvider>
            )}
        </>
    );
}

const shortcut = '{Control>}{Shift>}{Enter}{/Shift}{/Control}';
const cmdShortcut = '{Meta>}{Shift>}{Enter}{/Shift}{/Meta}';
const read = 'SELECT 1';
const remove = 'DELETE FROM scratch';
const insert = 'INSERT INTO scratch VALUES (42)';
const draft: NotebookCell = {type: 'markdown', id: 'draft', content: '# Keep'};
const sql = (content: string, i: number): NotebookCell => ({type: 'sql', id: `sql-${i}`, content});
const button = (name: string | RegExp) =>
    within(screen.getByRole('dialog')).getByRole('button', {name});

// Replay individual portal additions/removals, not just the final DOM of a React commit.
function trackDialogs() {
    let count = 0;
    let peak = 0;
    const dialogs = (nodes: NodeList) =>
        Array.from(nodes).filter(
            (node) =>
                node instanceof Element &&
                // The production warning has a titled overlay but no dialog role.
                (node.querySelector('[role="dialog"]') ||
                    (node.matches('[role="presentation"]') && node.querySelector('h2'))),
        ).length;
    const observer = new MutationObserver((records) => {
        for (const record of records) {
            count -= dialogs(record.removedNodes);
            count += dialogs(record.addedNodes);
            peak = Math.max(peak, count);
        }
    });
    observer.observe(document.body, {childList: true});
    onTestFinished(() => observer.disconnect());
    return () => peak;
}

async function setup(
    width: number,
    delay: boolean,
    statements: string[],
    leftCells = [sql('SELECT 8', 0), draft],
    rightOptions: {production?: boolean; secondTab?: boolean} = {},
) {
    vi.useFakeTimers({toFake: ['setInterval', 'clearInterval']});
    const user = userEvent.setup();
    const matches =
        width >= 1200
            ? [MEDIA_QUERIES.wide, MEDIA_QUERIES.intermediate, MEDIA_QUERIES.hover]
            : [MEDIA_QUERIES.coarsePointer];
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('matchMedia', (query: string) =>
        Object.assign(new EventTarget(), {matches: matches.some((m) => m === query)}),
    );
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(width / 2);
    const db = {A: createScratchDatabase(), B: createScratchDatabase(), C: createScratchDatabase()};
    const rows = () => [db.A.values(), db.B.values()];
    const cells = {A: leftCells, B: statements.map(sql)};
    client.call.mockReset();
    const notes = {
        A: await createNotebookFromState('Left', {cells: cells.A}, 'A', client),
        B: await createNotebookFromState('Right', {cells: cells.B}, 'B', client),
        C: await createNotebookFromState('Standalone', {cells: [sql('SELECT 17', 0)]}, 'C', client),
    };
    const other = rightOptions.secondTab
        ? await createNotebookFromState('Other', {cells: [sql('SELECT 2', 0)]}, 'B', client)
        : null;
    const otherTabs = other
        ? [{id: 'other', connectionId: 'B', type: 'notebook', title: 'Other', ...other}]
        : [];
    const slow = Promise.withResolvers<void>();
    const sent: string[] = [];
    client.call.mockImplementation(
        async (command: string, args: {connectionId: 'A' | 'B' | 'C'; query: string}) => {
            if (command === 'load_editor_preferences') {
                const id = args.connectionId;
                return {
                    active_tab_id: id,
                    tabs: [
                        {
                            id,
                            connectionId: id,
                            type: 'notebook',
                            title: {A: 'Left', B: 'Right', C: 'Standalone'}[id],
                            ...notes[id],
                        },
                        ...(id === 'B' ? otherTabs : []),
                    ],
                };
            }
            if (command !== 'execute_query') return;
            const {connectionId, query} = args;
            sent.push(`${connectionId}:${query}`);
            const result = db[connectionId].execute(query);
            if (query === read) await slow.promise;
            return result;
        },
    );
    const settings = {...DEFAULT_SETTINGS, safetyConfirmationDelayEnabled: delay};
    const context: DatabaseContextType = {
        ...database,
        connections: ['A', 'B', 'C'].map((id) => ({
            id,
            name: id,
            params: {driver: 'sqlite', database: ':memory:'},
            environment: id === 'B' && rightOptions.production ? 'production' : 'development',
        })),
    };
    const {unmount} = render(
        <StrictMode>
            <MemoryRouter initialEntries={['/editor']}>
                <SettingsContext.Provider value={{settings} as SettingsContextType}>
                    <DatabaseContext.Provider value={context}>
                        <KeybindingsProvider>
                            <RightSidebarProvider>
                                <ConnectionLayoutProvider>
                                    <AlertProvider>
                                        <ProductionGuardProvider>
                                            <SplitEditor />
                                        </ProductionGuardProvider>
                                    </AlertProvider>
                                </ConnectionLayoutProvider>
                            </RightSidebarProvider>
                        </KeybindingsProvider>
                    </DatabaseContext.Provider>
                </SettingsContext.Provider>
            </MemoryRouter>
        </StrictMode>,
    );
    await user.click(screen.getByText('Select both'));
    await user.click(screen.getByText('Split'));
    const a = leftCells.length
        ? await screen.findByDisplayValue('SELECT 8')
        : await screen.findByText('editor.notebook.emptyNotebook');
    const b = await screen.findByDisplayValue(statements[0]);
    expect(a).toBeVisible();
    expect(b).toBeVisible();
    const left = within(a.closest<HTMLElement>('.notebook')!);
    const right = within(b.closest<HTMLElement>('.notebook')!);
    const run = right.getByRole('button', {name: 'editor.notebook.runAll'});
    await act(() => flushAllPendingSaves());
    client.call.mockClear();
    const peak = trackDialogs();
    const busy = () => [notes.A, notes.B].map(({notebookId}) => isNotebookRunActive(notebookId));
    async function unchanged(expectedB = [41]) {
        await act(() => flushAllPendingSaves());
        expect(client.call.mock.calls.filter(([cmd]) => cmd === 'save_notebook')).toEqual([]);
        for (const id of ['A', 'B'] as const) {
            const current = getNotebookState(notes[id].notebookId)!.cells;
            expect(current).toMatchObject(cells[id]);
            expect(current.some((cell) => cell.isLoading)).toBe(false);
        }
        expect(busy()).toEqual([false, false]);
        expect(right.getByRole('button', {name: 'editor.notebook.runAll'})).toBeEnabled();
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.queryByText('environment.warnTitle')).toBeNull();
        expect(rows()).toEqual([[41], expectedB]);
    }
    async function openDelete() {
        if (width !== 1200)
            await user.click(left.getAllByLabelText('editor.notebook.moreActions').at(-1)!);
        const trigger = left.getAllByTitle('editor.notebook.deleteCell').at(-1)!;
        await user.click(trigger);
        expect(screen.getByTestId('focused')).toHaveTextContent('A');
        expect(screen.getByRole('dialog')).toHaveAccessibleName('editor.notebook.deleteCell');
        expect(button('common.cancel')).toHaveFocus();
        expect(left.getByRole('button', {name: 'editor.notebook.runAll'})).toBeDisabled();
        return trigger;
    }
    const release = async (id: 'A' | 'B' = 'B') => {
        await act(async () => slow.resolve());
        const state = getNotebookState(notes[id].notebookId)!;
        expect(state.cells.find((cell) => cell.content === read)?.result?.rows).toEqual([[1]]);
    };
    return {
        user,
        a,
        b,
        run,
        openDelete,
        release,
        sent,
        rows,
        busy,
        unchanged,
        peak,
        unmount,
        notes,
    };
}

afterEach(() => {
    _resetForTesting();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('split notebook confirmations', {timeout: 30_000}, () => {
    const cases = [320, 375, 1200].flatMap((width) =>
        [false, true].map((delay) => ({width, delay})),
    );
    for (const statement of [insert, remove]) {
        it.each(cases)(
            `blocks ${statement} behind a deletion ($width px, delay $delay)`,
            async ({width, delay}) => {
                const {user, openDelete, sent, busy, unchanged, peak, rows, a} = await setup(
                    width,
                    delay,
                    [statement],
                );
                const trigger = await openDelete();
                await user.keyboard(shortcut);
                expect(rows()).toEqual([[41], [41]]);
                expect(peak()).toBe(1);
                expect(sent).toEqual([]);
                expect(busy()).toEqual([false, false]);
                expect(button('common.cancel')).toHaveFocus();
                await user.tab();
                expect(button('common.delete')).toHaveFocus();
                await user.keyboard(cmdShortcut);
                await user.tab({shift: true});
                expect(button('common.cancel')).toHaveFocus();
                await user.keyboard(delay ? '{Escape}' : '{Enter}');
                expect(trigger).toHaveFocus();
                await unchanged();
                await user.click(a);
                await user.keyboard(shortcut);
                expect(sent).toEqual(['A:SELECT 8']);
                await unchanged();
                expect(peak()).toBe(1);
            },
        );
    }

    it.each(cases)(
        'aborts the competing plan after its read ($width px, delay $delay)',
        async ({width, delay}) => {
            const {user, run, openDelete, release, sent, busy, unchanged, peak} = await setup(
                width,
                delay,
                [read, remove, insert],
            );
            await user.click(run);
            expect(screen.getByTestId('focused')).toHaveTextContent('B');
            expect(sent).toEqual([`B:${read}`]);
            expect(busy()).toEqual([false, true]);
            const trigger = await openDelete();
            const original = screen.getByRole('dialog');
            await release();
            expect(peak()).toBe(1);
            expect(screen.getByRole('dialog')).toBe(original);
            expect(button('common.cancel')).toHaveFocus();
            expect(busy()).toEqual([false, false]);
            expect(screen.queryByText('editor.notebook.execution.guardDenied')).toBeNull();
            await user.tab({shift: true});
            await user.tab({shift: true});
            expect(button('common.delete')).toHaveFocus();
            await user.keyboard('{Escape}');
            expect(trigger).toHaveFocus();
            expect(sent).toEqual([`B:${read}`]);
            await unchanged();
            // A fresh request must be independently answerable. An explicit Cancel
            // (unlike a collision) still continues to INSERT with Stop on Error off.
            await user.click(run);
            expect(screen.getByRole('dialog')).toHaveAccessibleName('editor.dangerousQueryTitle');
            expect(button('common.cancel')).toHaveFocus();
            const confirm = button(/editor.dangerousQueryConfirm/);
            if (delay) {
                await user.tab();
                expect(button('common.close')).toHaveFocus();
                act(() => vi.advanceTimersByTime(4999));
                expect(confirm).toBeDisabled();
                act(() => vi.advanceTimersByTime(1));
                await user.tab({shift: true});
            } else await user.tab();
            expect(confirm).toBeEnabled();
            expect(confirm).toHaveFocus();
            await user.tab();
            expect(button('common.close')).toHaveFocus();
            await user.tab({shift: true});
            expect(confirm).toHaveFocus();
            await user.tab({shift: true});
            expect(button('common.cancel')).toHaveFocus();
            await user.tab();
            expect(confirm).toHaveFocus();
            await user.keyboard(shortcut);
            expect(confirm).toHaveFocus();
            await user.tab({shift: true});
            expect(button('common.cancel')).toHaveFocus();
            expect(sent).toEqual([`B:${read}`, `B:${read}`]);
            await user.keyboard('{Enter}');
            expect(sent).toEqual([`B:${read}`, `B:${read}`, `B:${insert}`]);
            expect(run).toHaveFocus();
            await unchanged([41, 42]);
            expect(peak()).toBe(1);
        },
    );

    for (const action of ['delete', 'clear', 'update']) {
        it.each(cases)(
            `keeps ${action} exclusive when a production write follows a read ($width px, delay $delay)`,
            async ({width, delay}) => {
                const left = [sql('SELECT 8', 0), draft];
                if (action === 'update') left.push(sql('UPDATE scratch SET n = 99', 1));
                const pair = await setup(width, delay, [read, remove, insert], left, {
                    production: true,
                });
                const {user, run, a, sent, notes, openDelete, release, peak, busy, unchanged} =
                    pair;
                const pane = within(a.closest<HTMLElement>('.notebook')!);
                if (action === 'clear') {
                    await user.click(a);
                    await user.keyboard(shortcut);
                }
                await user.click(run);
                if (action === 'delete') await openDelete();
                else if (action === 'update')
                    await user.click(pane.getByRole('button', {name: 'editor.notebook.runAll'}));
                else {
                    await user.click(pane.getAllByLabelText('editor.notebook.moreActions')[0]);
                    await user.click(
                        screen.getByRole('button', {name: 'editor.notebook.clearOutputs'}),
                    );
                }
                const original = screen.getByRole('dialog');
                expect(button('common.cancel')).toHaveFocus();
                const before = [...sent];
                expect(before).toContain(`B:${read}`);
                await release();
                expect(peak()).toBe(1);
                expect(screen.queryByText('environment.warnTitle')).toBeNull();
                expect(screen.getByRole('dialog')).toBe(original);
                expect(busy()).toEqual([action === 'update', false]);
                expect(getNotebookState(notes.B.notebookId)?.cells[1].error).toBeFalsy();
                await user.tab();
                await user.keyboard(shortcut);
                await user.tab({shift: true});
                expect(button('common.cancel')).toHaveFocus();
                await user.keyboard('{Enter}');
                expect(sent).toEqual(before);
                if (action === 'clear')
                    expect(getNotebookState(notes.A.notebookId)?.cells[0].result?.rows).toEqual([
                        [8],
                    ]);
                await unchanged();
            },
        );
    }

    it('blocks other shortcuts during a production prompt, then permits an explicit retry', async () => {
        const {user, a, run, sent, release, peak, busy, unchanged} = await setup(
            375,
            false,
            [read, remove],
            undefined,
            {production: true},
        );
        await user.click(run);
        await user.click(a);
        await release();
        expect(screen.getByText('environment.warnTitle')).toBeVisible();
        expect(a).toHaveFocus();
        await user.keyboard(shortcut);
        expect(sent).toEqual([`B:${read}`]);
        expect(busy()).toEqual([false, true]);
        await user.keyboard('{Escape}');
        await unchanged();
        await user.keyboard(shortcut);
        await user.click(run);
        const approve = screen.getByRole('button', {name: 'environment.warnConfirm'});
        await user.click(approve);
        expect(sent).toEqual([`B:${read}`, 'A:SELECT 8', `B:${read}`, `B:${remove}`]);
        expect(peak()).toBe(1);
        await unchanged([]);
    });

    it('leaves an existing production prompt in control when another run reaches DELETE', async () => {
        const {user, a, run, sent, release, peak, busy, unchanged} = await setup(
            375,
            false,
            ['UPDATE scratch SET n = 99'],
            ['SELECT 8', read, remove, insert].map(sql),
            {production: true},
        );
        await user.click(a);
        await user.keyboard(shortcut);
        expect(sent).toEqual(['A:SELECT 8', `A:${read}`]);
        await user.click(run);
        const warning = screen.getByText('environment.warnTitle');
        await release('A');
        expect(warning).toBeVisible();
        expect(peak()).toBe(1);
        expect(busy()).toEqual([false, true]);
        await user.click(screen.getByRole('checkbox', {name: 'environment.warnSnooze'}));
        await user.tab();
        expect(screen.getByRole('button', {name: 'common.cancel'})).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(sent).toEqual(['A:SELECT 8', `A:${read}`]);
        await unchanged();
    });

    it.each(['before', 'after'])(
        'aborts an unanswered production prompt when previewing another tab %s the read returns',
        async (when) => {
            const {user, run, sent, release, busy, unchanged} = await setup(
                375,
                false,
                [read, remove, insert],
                undefined,
                {production: true, secondTab: true},
            );
            await user.click(run);
            if (when === 'after') {
                await release();
                expect(screen.getByText('environment.warnTitle')).toBeVisible();
            }
            await user.keyboard('{Control>}{Tab}');
            expect(screen.getByDisplayValue('SELECT 2')).toBeVisible();
            if (when === 'before') await release();
            expect(screen.queryByText('environment.warnTitle')).toBeNull();
            expect(sent).toEqual([`B:${read}`]);
            expect(busy()).toEqual([false, false]);
            expect(run).not.toBeInTheDocument();
            await user.keyboard('{/Control}{Control>}{Tab}{/Control}');
            expect(screen.getByDisplayValue(read)).toBeVisible();
            await unchanged();
        },
    );

    for (const panel of ['outline', 'parameters']) {
        it.each(
            [320, 375].flatMap((width) => [true, false].map((leftFirst) => ({width, leftFirst}))),
        )(
            `returns Escape to the editing ${panel} pane ($width px, left first $leftFirst)`,
            async ({width, leftFirst}) => {
                const {user, sent, unchanged} = await setup(width, false, [insert]);
                const [left, right] = screen.getAllByTitle(`editor.notebook.${panel}`);
                await user.click(leftFirst ? left : right);
                await user.click(leftFirst ? right : left);
                const outline = panel === 'outline';
                const field = screen.getAllByLabelText(
                    `editor.notebook.${outline ? 'filterOutline' : 'paramName'}`,
                )[0];
                await user.type(field, 'Keep');
                if (outline) {
                    await user.keyboard('{Escape}');
                    expect(field).toHaveValue('');
                    expect(field).toHaveFocus();
                }
                await user.keyboard('{Escape}');
                expect(left).toHaveFocus();
                expect(left).toHaveAttribute('aria-expanded', 'false');
                expect(right).toHaveAttribute('aria-expanded', 'true');
                expect(screen.getByTestId('focused')).toHaveTextContent('A');
                await user.keyboard(shortcut);
                expect(sent).toEqual(['A:SELECT 8']);
                await unchanged();
            },
        );
    }

    it('runs the standalone notebook after hiding a split with a retained explorer selection', async () => {
        const {user, sent, b, notes} = await setup(375, false, [read]);
        await user.click(b);
        await user.click(screen.getByText('Switch to C'));
        const editor = await screen.findByDisplayValue('SELECT 17');
        expect(editor.closest('[data-split-pane]')).toBeNull();
        expect(screen.getByTestId('focused')).toHaveTextContent('B');
        await user.click(editor);
        await user.keyboard(shortcut);
        expect(sent).toEqual(['C:SELECT 17']);
        expect(getNotebookState(notes.C.notebookId)?.cells[0].result?.rows).toEqual([[17]]);
    });

    it('dismisses history without returning focus while dragging the split divider', async () => {
        const {user, a} = await setup(1200, false, [read]);
        const history = within(a.closest<HTMLElement>('.notebook')!).getByTitle(
            'editor.notebook.history.title',
        );
        await user.click(history);
        expect(history).toHaveAttribute('aria-expanded', 'true');
        const divider = screen.getByRole('separator', {name: 'sidebar.resizePanels'});
        vi.spyOn(divider.parentElement!, 'getBoundingClientRect').mockReturnValue(
            new DOMRect(0, 0, 1200, 600),
        );
        fireEvent.mouseDown(divider, {clientX: 600});
        fireEvent.mouseMove(document, {clientX: 720});
        fireEvent.mouseUp(document);
        expect(divider).toHaveAttribute('aria-valuenow', '60');
        expect(history).toHaveAttribute('aria-expanded', 'false');
        expect(history).not.toHaveFocus();
    });

    it.each([375, 1660])(
        'dismisses Export in A without consuming Escape for an older gap menu in B (%i px)',
        async (width) => {
            const {user, a, b, unchanged} = await setup(width, false, [read]);
            const gap = within(b.closest<HTMLElement>('.notebook')!)
                .getAllByLabelText('editor.notebook.addCell')
                .at(-1)!;
            const trigger = within(a.closest<HTMLElement>('.notebook')!).getByTitle(
                'editor.notebook.export',
            );
            await user.click(gap);
            for (let i = 0; i < 100 && document.activeElement !== trigger; i++)
                await user.tab({shift: true});
            expect(trigger).toHaveFocus();
            await user.keyboard('{Enter}');
            const html = screen.getByRole('button', {name: 'editor.notebook.exportHtml'});
            for (let i = 0; i < 5 && document.activeElement !== html; i++) await user.tab();
            expect(html).toHaveFocus();
            expect(screen.getByTestId('focused')).toHaveTextContent('A');
            expect(gap).toHaveAttribute('aria-expanded', 'true');
            await user.keyboard('{Escape}');
            expect(trigger).toHaveAttribute('aria-expanded', 'false');
            expect(trigger).toHaveFocus();
            expect(fireEvent.keyDown(trigger, {key: 'Escape'})).toBe(true);
            expect(gap).toHaveAttribute('aria-expanded', 'true');
            act(() => b.focus());
            await user.keyboard('{Escape}');
            expect(gap).toHaveAttribute('aria-expanded', 'false');
            expect(gap).toHaveFocus();
            await unchanged();
        },
    );

    it.each([375, 1660])(
        'dismisses the replacement Export menu before notebook history in A (%i px)',
        async (width) => {
            const {user, a, unchanged} = await setup(width, false, [read]);
            const left = within(a.closest<HTMLElement>('.notebook')!);
            const add = left.getByTitle('editor.notebook.addCell');
            const history = left.getByTitle('editor.notebook.history.title');
            const trigger = left.getByTitle('editor.notebook.export');
            await user.click(add);
            for (let i = 0; i < 100 && document.activeElement !== history; i++)
                await user.tab({shift: width === 375});
            expect(history).toHaveFocus();
            await user.keyboard('{Enter}');
            for (let i = 0; i < 20 && document.activeElement !== trigger; i++)
                await user.tab({shift: true});
            expect(trigger).toHaveFocus();
            expect(add).toHaveAttribute('aria-expanded', 'true');
            await user.keyboard('{Enter}');
            expect(add).toHaveAttribute('aria-expanded', 'false');
            expect(trigger).toHaveAttribute('aria-expanded', 'true');
            expect(history).toHaveAttribute('aria-expanded', 'true');
            await user.keyboard('{Escape}');
            expect(trigger).toHaveAttribute('aria-expanded', 'false');
            expect(trigger).toHaveFocus();
            expect(history).toHaveAttribute('aria-expanded', 'true');
            expect(screen.getByTestId('focused')).toHaveTextContent('A');
            await user.keyboard('{Escape}');
            expect(history).toHaveAttribute('aria-expanded', 'false');
            expect(history).toHaveFocus();
            await unchanged();
        },
    );

    it.each([375, 1600])(
        'routes Escape past a foreign toolbar menu to cell history (%i px)',
        async (width) => {
            const {user, a, b} = await setup(width, false, [read]);
            const history = within(b.closest<HTMLElement>('.notebook')!).getByTitle(
                'editor.notebook.executionHistory',
            );
            const trigger = within(a.closest<HTMLElement>('.notebook')!).getByTitle(
                'editor.notebook.export',
            );
            await user.click(history);
            await user.click(trigger);
            act(() => b.focus());
            expect(history).toHaveAttribute('aria-expanded', 'true');
            expect(trigger).toHaveAttribute('aria-expanded', 'true');
            await user.keyboard('{Escape}');
            expect(history).toHaveAttribute('aria-expanded', 'false');
            expect(b).toHaveFocus();
            expect(trigger).toHaveAttribute('aria-expanded', 'true');
            act(() => a.focus());
            await user.keyboard('{Escape}');
            expect(trigger).toHaveAttribute('aria-expanded', 'false');
            expect(trigger).toHaveFocus();
        },
    );

    it('does not move focus from Markdown to the only open panel in a different pane', async () => {
        const {user, sent, notes, rows} = await setup(375, false, [insert]);
        const right = screen.getAllByTitle('editor.notebook.parameters')[1];
        await user.click(right);
        const input = screen.getByDisplayValue('# Keep');
        await user.click(input);
        await user.keyboard('{End}x{Escape}');
        expect(input).toHaveFocus();
        expect(right).toHaveAttribute('aria-expanded', 'true');
        await act(() => flushAllPendingSaves());
        expect(getNotebookState(notes.A.notebookId)?.cells[1].content).toBe('# Keepx');
        await user.keyboard(shortcut);
        expect(sent).toEqual(['A:SELECT 8']);
        expect(rows()).toEqual([[41], [41]]);
    });

    it.each(['toolbar', 'gap'])(
        'does not steal focus back to a %s menu after tabbing into another pane',
        async (menu) => {
            const pair = await setup(375, false, [read]);
            const {user, sent, release, unchanged} = pair;
            await visitRightFromMenu(pair, menu === 'gap');
            const active = document.activeElement;
            await user.keyboard('{Escape}');
            expect(active).toHaveFocus();
            await user.keyboard(shortcut);
            expect(sent).toEqual([`B:${read}`]);
            await release();
            await unchanged();
        },
    );

    it('releases an unanswered prompt when the split unmounts', async () => {
        const first = await setup(375, false, [remove, insert]);
        await first.user.click(first.run);
        expect(button('common.cancel')).toHaveFocus();
        await act(async () => first.unmount());
        expect(first.busy()).toEqual([false, false]);
        expect(first.sent).toEqual([]);
        expect(first.rows()).toEqual([[41], [41]]);
        const next = await setup(375, false, [remove]);
        await next.user.click(next.run);
        await next.user.tab();
        expect(button('editor.dangerousQueryConfirm')).toHaveFocus();
        await next.user.keyboard('{Enter}');
        expect(next.sent).toEqual([`B:${remove}`]);
        expect(next.run).toHaveFocus();
        await next.unchanged([]);
    });

    it('routes Run All only to the focused pane when both tabs are active', async () => {
        const {user, a, b, sent, rows, busy, peak} = await setup(1200, false, [insert]);
        await user.click(a);
        await user.keyboard(shortcut);
        expect(sent).toEqual(['A:SELECT 8']);
        await user.click(b);
        await user.keyboard(shortcut);
        expect(sent).toEqual(['A:SELECT 8', `B:${insert}`]);
        expect(rows()).toEqual([[41], [41, 42]]);
        expect(busy()).toEqual([false, false]);
        expect(peak()).toBe(0);
    });

    it.each([
        ...cases.map((c) => ({...c, answer: 'Enter'})),
        ...['Escape', 'click Cancel', 'click Confirm'].map((answer) => ({
            width: 1200,
            delay: false,
            answer,
        })),
    ])(
        'returns Run All to the editing pane after $answer ($width px, delay $delay)',
        async ({width, delay, answer}) => {
            const {user, run, sent, release, rows, busy, peak, notes} = await setup(width, delay, [
                insert,
                read,
                remove,
            ]);
            const markdown = screen.getByRole('combobox', {name: 'editor.notebook.markdownCell'});
            await user.click(run);
            expect(sent).toEqual([`B:${insert}`, `B:${read}`]);
            expect(rows()).toEqual([[41], [41, 42]]);
            await user.click(markdown);
            expect(markdown).toHaveFocus();
            await release();
            expect(button('common.cancel')).toHaveFocus();
            expect(screen.getByTestId('focused')).toHaveTextContent('A');
            const approve = answer === 'click Confirm';
            if (approve) await user.click(button('editor.dangerousQueryConfirm'));
            else if (answer === 'click Cancel') await user.click(button('common.cancel'));
            else await user.keyboard(`{${answer}}`);
            expect(markdown).toHaveFocus();
            expect(screen.getByTestId('focused')).toHaveTextContent('A');
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(busy()).toEqual([false, false]);
            const expectedRows = [[41], approve ? [] : [41, 42]];
            expect(rows()).toEqual(expectedRows);
            expect(sent).toEqual([`B:${insert}`, `B:${read}`, ...(approve ? [`B:${remove}`] : [])]);

            // No click to re-select the pane between the portal closing and Run All.
            await user.keyboard('{End}x');
            await act(() => flushAllPendingSaves());
            expect(markdown).toHaveValue('# Keepx');
            const saves = client.call.mock.calls.filter(([cmd]) => cmd === 'save_notebook');
            expect(saves).toEqual([
                ['save_notebook', expect.objectContaining({connectionId: 'A', ...notes.A})],
            ]);
            expect(JSON.parse(saves[0][1].content).cells[1].content).toBe('# Keepx');
            expect(markdown).toHaveFocus();
            const before = sent.length;
            await user.keyboard(shortcut);
            expect(rows()).toEqual(expectedRows);
            expect(sent.slice(before)).toEqual(['A:SELECT 8']);
            expect(screen.getByTestId('focused')).toHaveTextContent('A');
            expect(busy()).toEqual([false, false]);
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(peak()).toBe(1);
        },
    );

    async function visitRightFromMenu(
        {user, a, b}: Awaited<ReturnType<typeof setup>>,
        gap = false,
    ) {
        const left = within(a.closest<HTMLElement>('.notebook')!);
        const more = gap
            ? left.getAllByLabelText('editor.notebook.addCell').at(-1)!
            : left.getAllByLabelText('editor.notebook.moreActions')[0];
        await user.click(more);
        await user.tab();
        const save = screen.getByRole('button', {
            name: gap ? 'editor.notebook.addSqlCell' : 'common.save',
        });
        expect(save).toHaveFocus();
        const right = b.closest<HTMLElement>('.notebook')!;
        const add = within(right).getAllByLabelText('editor.notebook.addCell').at(-1)!;
        const tabTo = async (target: HTMLElement, shift = false) => {
            for (let i = 0; i < 12 && document.activeElement !== target; i++)
                await user.tab({shift});
            expect(target).toHaveFocus();
        };
        await tabTo(add, true);
        expect(screen.getByTestId('focused')).toHaveTextContent('B');
        expect(more).toHaveAttribute('aria-expanded', 'true');
        return {more, save, tabTo};
    }

    it.each([320, 375, 1200].flatMap((width) => ['Tab', 'click'].map((via) => ({width, via}))))(
        'routes the toolbar portal shortcut back to its notebook via $via ($width px)',
        async ({width, via}) => {
            const pair = await setup(width, false, [insert]);
            const {user, sent, busy, rows, notes, peak} = pair;
            const {tabTo} = await visitRightFromMenu(pair);
            const stop = screen.getByRole('button', {name: 'editor.notebook.stopOnError'});
            if (via === 'click') await user.click(stop);
            else {
                await tabTo(stop);
                await user.keyboard(' ');
            }
            expect(screen.getByTestId('focused')).toHaveTextContent('A');
            expect(stop).toHaveFocus();
            expect(stop).toHaveAttribute('aria-pressed', 'true');
            await act(() => flushAllPendingSaves());
            const saves = client.call.mock.calls.filter(([cmd]) => cmd === 'save_notebook');
            expect(saves).toEqual([
                ['save_notebook', expect.objectContaining({connectionId: 'A', ...notes.A})],
            ]);
            expect(JSON.parse(saves[0][1].content).stopOnError).toBe(true);
            expect(sent).toEqual([]);
            await user.keyboard(shortcut);
            expect({sent, rows: rows()}).toEqual({sent: ['A:SELECT 8'], rows: [[41], [41]]});
            expect(screen.getByTestId('focused')).toHaveTextContent('A');
            expect(busy()).toEqual([false, false]);
            expect(peak()).toBe(0);
        },
    );

    it('does not run the other pane from an empty notebook toolbar portal', async () => {
        const pair = await setup(375, false, [insert], []);
        const {user, sent, rows, busy} = pair;
        const {save, tabTo} = await visitRightFromMenu(pair);
        await tabTo(save);
        await user.keyboard(shortcut);
        expect({sent, rows: rows()}).toEqual({sent: [], rows: [[41], [41]]});
        expect(screen.getByTestId('focused')).toHaveTextContent('A');
        expect(busy()).toEqual([false, false]);
    });

    it('keeps the toolbar portal key source if focus moves before window dispatch', async () => {
        const pair = await setup(375, false, [insert]);
        const {user, b, sent, unchanged} = pair;
        const {save, tabTo} = await visitRightFromMenu(pair);
        await tabTo(save);
        await user.keyboard('{Control>}{Shift>}');
        save.addEventListener('keydown', () => flushSync(() => b.focus()), {once: true});
        await user.keyboard('{Enter}{/Shift}{/Control}');
        expect(b).toHaveFocus();
        expect(sent).toEqual(['A:SELECT 8']);
        await unchanged();
    });

    it('keeps the toolbar portal owner after Save and dismissing its alert', async () => {
        const pair = await setup(375, false, [insert]);
        const {user, sent, rows, notes} = pair;
        const {save, tabTo} = await visitRightFromMenu(pair);
        await tabTo(save);
        await user.keyboard('{Enter}');
        expect(await screen.findByText('editor.notebook.saved')).toBeVisible();
        expect(client.call).toHaveBeenCalledWith(
            'save_notebook',
            expect.objectContaining({
                connectionId: 'A',
                ...notes.A,
            }),
        );
        await user.keyboard('{Escape}');
        expect(screen.queryByText('editor.notebook.saved')).toBeNull();
        await user.keyboard(shortcut);
        expect({sent, rows: rows()}).toEqual({sent: ['A:SELECT 8'], rows: [[41], [41]]});
    });

    for (const statement of [insert, remove]) {
        it.each(cases)(
            `blocks ${statement} behind Clear Outputs ($width px, delay $delay)`,
            async ({width, delay}) => {
                const pair = await setup(width, delay, [statement]);
                const {user, a, sent, rows, peak, busy, unchanged, notes} = pair;
                await user.click(a);
                await user.keyboard(shortcut);
                const {more, tabTo} = await visitRightFromMenu(pair);
                const clear = 'editor.notebook.clearOutputs';
                await tabTo(screen.getByRole('button', {name: clear}));
                await user.keyboard('{Enter}');
                const dialog = screen.getByRole('dialog', {name: clear});
                expect(button('common.cancel')).toHaveFocus();
                await user.keyboard(shortcut);
                expect({sent, rows: rows(), busy: busy(), peak: peak()}).toEqual({
                    sent: ['A:SELECT 8'],
                    rows: [[41], [41]],
                    busy: [false, false],
                    peak: 1,
                });
                expect(screen.getByRole('dialog')).toBe(dialog);
                await user.tab();
                expect(button(clear)).toHaveFocus();
                await user.keyboard(cmdShortcut);
                await user.tab({shift: true});
                expect(button('common.cancel')).toHaveFocus();
                await user.keyboard(delay ? '{Escape}' : '{Enter}');
                expect(more).toHaveFocus();
                expect(getNotebookState(notes.A.notebookId)?.cells[0].result?.rows).toEqual([[8]]);
                await user.keyboard(shortcut);
                expect(sent).toEqual(['A:SELECT 8', 'A:SELECT 8']);
                expect(peak()).toBe(1);
                await unchanged();
            },
        );
    }

    it('keeps Clear Outputs exclusive when a competing read reaches a SQL prompt', async () => {
        const pair = await setup(375, true, [read, remove, insert]);
        const {user, a, run, sent, peak, release, notes, busy, rows} = pair;
        await user.click(a);
        await user.keyboard(shortcut);
        await user.click(run);
        const {tabTo} = await visitRightFromMenu(pair);
        const clear = 'editor.notebook.clearOutputs';
        await tabTo(screen.getByRole('button', {name: clear}));
        await user.keyboard('{Enter}');
        const original = screen.getByRole('dialog', {name: clear});
        await release();
        expect(peak()).toBe(1);
        expect(screen.getByRole('dialog')).toBe(original);
        expect(button('common.cancel')).toHaveFocus();
        expect(busy()).toEqual([false, false]);
        await user.tab({shift: true});
        await user.tab({shift: true});
        expect(button(clear)).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(getNotebookState(notes.A.notebookId)?.cells[0].result).toBeNull();
        expect(sent).toEqual(['A:SELECT 8', `B:${read}`]);
        expect(rows()).toEqual([[41], [41]]);
    });

    it('follows focus across the pane boundary in both Tab directions', async () => {
        const {user, a, sent, unchanged} = await setup(1200, false, [insert]);
        const closeB = screen.getAllByTitle('sidebar.closePanel')[1];
        // Two focus events can arrive before React renders either selection.
        act(() => {
            closeB.focus();
            a.focus();
        });
        expect(screen.getByTestId('focused')).toHaveTextContent('A');
        act(() => closeB.focus());
        expect(screen.getByTestId('focused')).toHaveTextContent('B');
        await user.tab({shift: true});
        expect(screen.getByTestId('focused')).toHaveTextContent('A');
        await user.tab();
        expect(closeB).toHaveFocus();
        await user.keyboard(shortcut);
        expect(sent).toEqual([`B:${insert}`]);
        await user.tab({shift: true});
        await user.keyboard(shortcut);
        expect(sent).toEqual([`B:${insert}`, 'A:SELECT 8']);
        await unchanged([41, 42]);
    });

    it('uses the clicked pane for blank space but the input pane for retained focus', async () => {
        const {user, a, b, sent, unchanged} = await setup(1200, false, [insert]);
        await user.click(a);
        await user.click(b.closest<HTMLElement>('.notebook')!);
        expect(document.body).toHaveFocus();
        await user.keyboard(shortcut);
        expect(sent).toEqual([`B:${insert}`]);

        // The drag grip prevents mousedown's default focus change, even without a drag.
        await user.click(a);
        await user.click(screen.getAllByTitle('sidebar.movePanel')[1]);
        expect(a).toHaveFocus();
        await user.keyboard(shortcut);
        expect(sent).toEqual([`B:${insert}`, 'A:SELECT 8']);
        expect(screen.getByTestId('focused')).toHaveTextContent('A');
        await unchanged([41, 42]);
    });

    it('does not redirect an in-flight shortcut when focus changes before window bubbling', async () => {
        const {user, a, b, sent, unchanged} = await setup(1200, false, [insert]);
        await user.click(a);
        await user.keyboard('{Control>}{Shift>}');
        a.addEventListener('keydown', () => flushSync(() => b.focus()), {once: true});
        await user.keyboard('{Enter}{/Shift}{/Control}');
        expect(b).toHaveFocus();
        expect(screen.getByTestId('focused')).toHaveTextContent('B');
        expect(sent).toEqual(['A:SELECT 8']);
        await unchanged();
    });

    it('blocks the focused pane while the other pane awaits SQL confirmation', async () => {
        const {user, a, run, release, sent, unchanged, peak} = await setup(375, false, [
            read,
            remove,
        ]);
        await user.click(run);
        await user.click(a);
        await release();
        expect(screen.getByTestId('focused')).toHaveTextContent('A');
        expect(button('common.cancel')).toHaveFocus();
        await user.keyboard(shortcut);
        await user.tab();
        expect(button('editor.dangerousQueryConfirm')).toHaveFocus();
        await user.keyboard(cmdShortcut);
        await user.keyboard('{Escape}');
        expect(a).toHaveFocus();
        expect(sent).toEqual([`B:${read}`]);
        await unchanged();
        expect(peak()).toBe(1);
    });
});
