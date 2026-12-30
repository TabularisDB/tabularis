import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {useCallback, useState} from 'react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {DataComparePlan, DataCompareResult} from '@/api/contract';
import {DataCompareView} from '@/components/compare/DataCompareView';
import type {Tab} from '@/types/editor';
import {createCompareConfig, withSide, type CompareConfig} from '@/utils/dataCompare';
import {forgetCompareSessions, reportCompareProgress} from '@/utils/dataCompareStore';
import {column, plan, result, ROWS} from '../../support/dataCompare';
import {chooseOption, openSelect, optionLabels} from '../../support/select';

const mocks = vi.hoisted(() => ({
    call: vi.fn(),
    subscribe: vi.fn(),
    openConsole: vi.fn(),
    updateTab: vi.fn(),
    connections: [
        {id: 'live', name: 'Live', params: {driver: 'mysql', database: 'shop'}},
        {id: 'staging', name: 'Staging', params: {driver: 'mysql', database: ['one', 'two']}},
        {id: 'pg', name: 'Warehouse', params: {driver: 'some-plugin', database: 'dwh'}},
        {id: 'api', name: 'API', params: {driver: 'no-sql', database: 'x'}},
        {id: 'all', name: 'Everything', params: {driver: 'mysql', database: ''}},
        {id: 'file', name: 'File', params: {driver: 'files', database: '/data/new.db'}},
    ],
    settings: {} as Record<string, unknown>,
    drivers: [
        {
            id: 'mysql',
            capabilities: {
                file_based: false,
                folder_based: false,
                schemas: false,
                manual_commit: true,
            },
        },
        {id: 'some-plugin', capabilities: {file_based: false, schemas: true}},
        {id: 'files', capabilities: {file_based: true, schemas: false}},
        {id: 'no-sql', capabilities: {table_export: false}},
    ],
}));
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, values?: Record<string, unknown>) =>
            values ? `${key} ${Object.values(values).join('|')}` : key,
    }),
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => mocks}));
vi.mock('@/hooks/useDatabase', () => ({useDatabase: () => ({connections: mocks.connections})}));
vi.mock('@/hooks/useDriverManifests', () => ({useDriverManifests: () => mocks.drivers}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: mocks.settings})}));
vi.mock('@/hooks/useOpenConsole', () => ({useOpenConsole: () => mocks.openConsole}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: () => ({
        matchesShortcut: (event: KeyboardEvent, id: string) =>
            event.key === 'F7' && event.shiftKey === (id === 'previous_difference'),
    }),
}));
vi.mock('@/components/ui/SqlPreview', () => ({
    SqlPreview: ({sql}: {sql: string}) => <pre data-testid="sql">{sql}</pre>,
}));
vi.mock('@/components/ui/CellDiffEditor', () => ({
    CellDiffEditor: (props: {original: string; modified: string}) => (
        <div data-testid="diff">{`${props.original} -> ${props.modified}`}</div>
    ),
}));
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => ({
        getTotalSize: () => count * 28,
        getVirtualItems: () =>
            Array.from({length: count}, (_, index) => ({index, key: index, start: index * 28})),
        scrollToIndex: () => {},
    }),
}));

const base = withSide(createCompareConfig({connectionId: 'live', table: 'customers'}), 'target', {
    connectionId: 'pg',
    schema: 'public',
    table: 'customers',
});

function setup(
    answers: {
        plan?: DataComparePlan | Promise<DataComparePlan>;
        result?: DataCompareResult | Promise<DataCompareResult>;
    } = {},
) {
    mocks.call.mockImplementation((command: string, args: {request: Record<string, unknown>}) => {
        switch (command) {
            case 'plan_data_compare':
                return Promise.resolve(answers.plan ?? plan());
            case 'run_data_compare':
                return Promise.resolve(answers.result ?? result());
            case 'get_schemas':
                return Promise.resolve(
                    (args as unknown as {connectionId: string}).connectionId === 'pg'
                        ? ['public', 'staging']
                        : [],
                );
            case 'get_tables':
                return Promise.resolve([{name: 'customers'}, {name: 'orders'}]);
            case 'get_available_databases':
                return Promise.resolve(['crm', 'shop']);
            case 'get_data_compare_rows': {
                const kinds = args.request.kinds as string[];
                const rows = ROWS.filter((row) => kinds.includes(row.kind));
                return Promise.resolve({total: rows.length, rows});
            }
            case 'get_data_compare_row':
                return Promise.resolve(ROWS.find((row) => row.id === args.request.id));
            case 'build_data_compare_script':
                return Promise.resolve({
                    sql: args.request.transaction ? 'BEGIN; X; COMMIT;' : 'X;',
                    deletes: 0,
                    updates: 1,
                    inserts: 1,
                    leftOut: 0,
                    totalBytes: 20,
                    cut: false,
                });
            default:
                return Promise.resolve();
        }
    });
}

function Harness({
    initial,
    isActive = true,
    isPaneFocused,
}: {
    initial: CompareConfig;
    isActive?: boolean;
    isPaneFocused?: boolean;
}) {
    const [tab, setTab] = useState(
        () => ({id: 'tab', type: 'compare', title: '', compareConfig: initial}) as unknown as Tab,
    );
    const updateTab = useCallback((id: string, change: Partial<Tab>) => {
        mocks.updateTab(id, change);
        setTab((before) => ({...before, ...change}));
    }, []);
    return (
        <DataCompareView
            tab={tab}
            updateTab={updateTab}
            isActive={isActive}
            isPaneFocused={isPaneFocused}
        />
    );
}

/** A rejection that is handled later than the test creates it. */
function failing(message: string): Promise<never> {
    const failure = Promise.reject(new Error(message));
    failure.catch(() => {});
    return failure;
}

const requests = (command: string) =>
    mocks.call.mock.calls.filter(([name]) => name === command).map(([, args]) => args.request);
const runButton = () => screen.getByRole('button', {name: /^dataCompare\.run(Again)?$/});
const side = (name: string, field: string) =>
    screen.getByRole('button', {
        name: `dataCompare.sideField dataCompare.${name}|dataCompare.${field}`,
    });
const rows = () => within(screen.getByRole('grid')).getAllByRole('row').slice(1);
const selected = () => rows().findIndex((row) => row.ariaSelected === 'true');
const scriptButton = () => screen.getByRole('button', {name: 'dataCompare.script.create'});

async function compared(answers?: Parameters<typeof setup>[0], initial = base) {
    setup(answers);
    const view = render(<Harness initial={initial} />);
    await waitFor(() => expect(runButton()).toBeEnabled());
    fireEvent.click(runButton());
    await screen.findByText(/^dataCompare\.footer/);
    return view;
}

describe('DataCompareView', () => {
    beforeEach(() => {
        forgetCompareSessions(mocks as never, ['tab']);
        vi.clearAllMocks();
        mocks.settings = {};
        mocks.subscribe.mockResolvedValue(() => {});
        mocks.openConsole.mockResolvedValue(undefined);
    });

    it('offers readable connections and completes the target', async () => {
        setup();
        render(
            <Harness initial={createCompareConfig({connectionId: 'live', table: 'customers'})} />,
        );
        expect(screen.getByText('dataCompare.emptyTitle')).toBeInTheDocument();
        openSelect(side('target', 'connection'));
        expect(optionLabels()).toEqual(['Live', 'Staging', 'Warehouse', 'Everything', 'File']);
        fireEvent.click(screen.getByRole('option', {name: 'Warehouse'}));
        await waitFor(() => expect(side('target', 'schema')).toHaveTextContent('public'));
        expect(side('target', 'table')).toHaveTextContent('customers');
        expect(mocks.updateTab).toHaveBeenLastCalledWith(
            'tab',
            expect.objectContaining({title: 'customers ⇄'}),
        );
    });

    it('asks for the database of a connection that shows several', async () => {
        setup();
        render(<Harness initial={base} />);
        chooseOption(side('target', 'connection'), 'Staging');
        await waitFor(() => expect(side('target', 'database')).toHaveTextContent('one'));
        await waitFor(() =>
            expect(mocks.call).toHaveBeenCalledWith('get_tables', {
                connectionId: 'staging',
                database: 'one',
            }),
        );
    });

    it('does not start without a key and starts with a chosen one', async () => {
        setup({
            plan: plan({
                columns: [column('code'), column('blob', {canBeKey: false})],
                issues: [{code: 'noKey'}],
            }),
        });
        render(<Harness initial={base} />);
        expect(await screen.findByText(/^dataCompare\.issue\.noKey/)).toBeInTheDocument();
        expect(runButton()).toBeDisabled();
        fireEvent.click(screen.getByRole('button', {name: /^dataCompare\.columnsSummary/}));
        const key = (name: string) =>
            screen.getByRole('checkbox', {name: `dataCompare.useAsKey ${name}`});
        expect(key('blob')).toBeDisabled();
        fireEvent.click(key('code'));
        // Shown at once, before the plan has followed.
        expect(key('code')).toBeChecked();
        // Without its last column there would be no key.
        expect(key('code')).toBeDisabled();
        await waitFor(() =>
            expect(requests('plan_data_compare').at(-1)).toMatchObject({keyColumns: ['code']}),
        );
    });

    it('keeps two quick clicks on key columns', async () => {
        setup();
        render(<Harness initial={base} />);
        await waitFor(() => expect(runButton()).toBeEnabled());
        fireEvent.click(screen.getByRole('button', {name: /^dataCompare\.columnsSummary/}));
        fireEvent.click(screen.getByRole('checkbox', {name: 'dataCompare.useAsKey name'}));
        fireEvent.click(screen.getByRole('checkbox', {name: 'dataCompare.useAsKey note'}));
        expect(
            screen.getByRole('button', {name: /^dataCompare\.columnsSummary id, name, note/}),
        ).toBeInTheDocument();
        await waitFor(() =>
            expect(requests('plan_data_compare').at(-1)).toMatchObject({
                keyColumns: ['id', 'name', 'note'],
            }),
        );
    });

    it('needs a database on a connection that shows all of them', async () => {
        setup();
        render(<Harness initial={base} />);
        await waitFor(() => expect(runButton()).toBeEnabled());
        chooseOption(side('target', 'connection'), 'Everything');
        await waitFor(() => expect(side('target', 'database')).toBeEnabled());
        expect(side('target', 'table')).toBeDisabled();
        expect(runButton()).toBeDisabled();
        const asked = mocks.call.mock.calls.filter(([name]) => name === 'get_tables');
        expect(asked).not.toContainEqual(['get_tables', {connectionId: 'all'}]);
        chooseOption(side('target', 'database'), 'shop');
        await waitFor(() => expect(side('target', 'table')).toHaveTextContent('customers'));
        await waitFor(() => expect(runButton()).toBeEnabled());
        expect(requests('plan_data_compare').at(-1)).toMatchObject({
            targetConnectionId: 'all',
            targetDatabase: 'shop',
        });
        fireEvent.click(runButton());
        expect(await screen.findByText('Everything · shop.customers')).toBeInTheDocument();
    });

    it('starts on the database of the other side when the connection has it', async () => {
        setup();
        const source = {connectionId: 'live', database: 'two', table: 'customers'};
        render(<Harness initial={createCompareConfig(source)} />);
        chooseOption(side('target', 'connection'), 'Staging');
        await waitFor(() => expect(side('target', 'database')).toHaveTextContent('two'));
    });

    it('asks again after a failure', async () => {
        setup({plan: failing('no route to host')});
        render(<Harness initial={base} />);
        expect(await screen.findByRole('alert')).toHaveTextContent('no route to host');
        expect(runButton()).toBeDisabled();
        setup();
        fireEvent.click(screen.getByRole('button', {name: 'dataCompare.reload'}));
        await waitFor(() => expect(runButton()).toBeEnabled());
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        const tables = mocks.call.mock.calls.filter(([name]) => name === 'get_tables');
        expect(tables).toHaveLength(4);
    });

    it('drops the error of a run once the setup is another', async () => {
        setup({result: failing('lost connection')});
        render(<Harness initial={base} />);
        await waitFor(() => expect(runButton()).toBeEnabled());
        fireEvent.click(runButton());
        expect(await screen.findByRole('alert')).toHaveTextContent('lost connection');
        fireEvent.click(screen.getByRole('checkbox', {name: 'dataCompare.ignoreCase'}));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('asks nothing while the tab is in the background', () => {
        setup();
        render(<Harness initial={base} isActive={false} />);
        expect(mocks.call).not.toHaveBeenCalled();
    });

    it('lists the differences side by side', async () => {
        await compared();
        const [inserted, updated, deleted] = rows();
        expect(inserted).toHaveTextContent('dataCompare.kind.insert');
        expect(within(inserted).getAllByText('Ada')).toHaveLength(1);
        expect(within(updated).getByText('new')).toHaveClass('bg-semantic-modified/20');
        expect(within(updated).getByText('old')).toHaveClass('bg-semantic-modified/20');
        expect(within(updated).getAllByText('Bruno')[0]).not.toHaveClass('bg-semantic-modified/20');
        expect(within(deleted).getByText('dataGrid.null')).toBeInTheDocument();
        expect(screen.getByText(/^dataCompare\.footer 12\|12\|1\.50 s/)).toBeInTheDocument();
        expect(screen.getByText('Live · shop.customers')).toHaveTextContent('dataCompare.source');
        expect(screen.getByText('Warehouse · public.customers')).toHaveTextContent(
            'dataCompare.target',
        );
    });

    it('hides sensitive values until they are revealed', async () => {
        const columns = [column('id', {isKey: true}), column('name'), column('api_token')];
        await compared({result: result({columns})});
        const [, updated] = rows();
        expect(within(updated).queryByText('old')).not.toBeInTheDocument();
        expect(within(updated).getAllByText('••••••')).toHaveLength(2);
        // That it differs is still said.
        expect(within(updated).getAllByText('(dataCompare.kind.update)')).toHaveLength(2);

        fireEvent.doubleClick(updated);
        const detail = await screen.findByRole('region', {name: 'dataCompare.detailLabel'});
        await waitFor(() => expect(requests('get_data_compare_row')).toHaveLength(1));
        expect(within(detail).getAllByText('••••••')).toHaveLength(2);
        expect(within(detail).queryByRole('button', {name: 'api_token'})).toBeNull();

        fireEvent.click(screen.getAllByRole('button', {name: 'dataGrid.revealColumn'})[0]);
        expect(within(updated).getByText('old')).toBeInTheDocument();
        expect(within(detail).getByText('new')).toBeInTheDocument();
        fireEvent.click(screen.getAllByRole('button', {name: 'dataGrid.maskColumn'})[0]);
        expect(within(updated).queryByText('old')).not.toBeInTheDocument();
    });

    it('hides a value that only the settings of the target call sensitive', async () => {
        mocks.settings = {columnMaskingOverrides: {pg: {include: ['customers.id']}}};
        const counts = {...result().counts, duplicateKeys: 1};
        await compared({result: result({counts, duplicateSample: ['7']})});
        expect(screen.getByText('dataCompare.duplicateKeys 1|••••••')).toBeInTheDocument();
        expect(
            screen.getAllByRole('checkbox', {name: 'dataCompare.includeRow ••••••'}),
        ).toHaveLength(3);
    });

    it('shows only the kinds that are switched on', async () => {
        await compared();
        const insert = screen.getByRole('button', {name: /dataCompare\.kind\.insert/});
        expect(insert).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(insert);
        await waitFor(() => expect(rows()).toHaveLength(2));
        // The row that was current is another one now.
        fireEvent.keyDown(window, {key: 'F7'});
        expect(selected()).toBe(0);
        fireEvent.click(insert);
        await waitFor(() => expect(rows()).toHaveLength(3));
        expect(selected()).toBe(-1);
        fireEvent.click(insert);
        fireEvent.click(screen.getByRole('button', {name: /dataCompare\.kind\.update/}));
        fireEvent.click(screen.getByRole('button', {name: /dataCompare\.kind\.delete/}));
        expect(await screen.findByText('dataCompare.noRowsOfKinds')).toBeInTheDocument();
    });

    it('can hide the columns that never differ', async () => {
        await compared();
        expect(screen.getAllByRole('columnheader', {name: 'name'})).toHaveLength(2);
        fireEvent.click(screen.getByRole('checkbox', {name: 'dataCompare.onlyChangedColumns'}));
        expect(screen.queryByRole('columnheader', {name: 'name'})).not.toBeInTheDocument();
        expect(screen.getAllByRole('columnheader', {name: 'id'})).toHaveLength(2);
        expect(screen.getAllByRole('columnheader', {name: 'note'})).toHaveLength(2);
    });

    it('steps through the differences with the shortcut and opens one', async () => {
        await compared();
        await waitFor(() => expect(rows()).toHaveLength(3));
        fireEvent.keyDown(window, {key: 'F7'});
        fireEvent.keyDown(window, {key: 'F7'});
        expect(selected()).toBe(1);
        fireEvent.keyDown(screen.getByRole('grid'), {key: 'Enter'});
        const detail = await screen.findByRole('region', {name: 'dataCompare.detailLabel'});
        expect(within(detail).queryByText('name')).not.toBeInTheDocument();
        expect(within(detail).getByText('note')).toBeInTheDocument();
        fireEvent.click(within(detail).getByRole('button', {name: 'note'}));
        expect(await screen.findByTestId('diff')).toHaveTextContent('old -> new');
        fireEvent.click(within(detail).getByRole('checkbox'));
        expect(within(detail).getByText('name')).toBeInTheDocument();
        fireEvent.keyDown(window, {key: 'F7', shiftKey: true});
        expect(selected()).toBe(0);
        // The detail stays open and shows the other row.
        expect(await within(detail).findByText('Ada')).toBeInTheDocument();
    });

    it.each([
        ['in a background tab', {isActive: false}],
        ['in the other pane', {isPaneFocused: false}],
    ])('leaves the shortcut alone %s', async (_, props) => {
        const {rerender} = await compared();
        await waitFor(() => expect(rows()).toHaveLength(3));
        rerender(<Harness initial={base} {...props} />);
        fireEvent.keyDown(window, {key: 'F7'});
        expect(selected()).toBe(-1);
    });

    it('takes the shortcut before an editor that has it too', async () => {
        await compared();
        await waitFor(() => expect(rows()).toHaveLength(3));
        const editor = document.body.appendChild(document.createElement('textarea'));
        const ownAction = vi.fn((event: KeyboardEvent) => event.stopPropagation());
        editor.addEventListener('keydown', ownAction);
        fireEvent.keyDown(editor, {key: 'F7'});
        expect(selected()).toBe(0);
        expect(ownAction).not.toHaveBeenCalled();
        editor.remove();
    });

    it('goes on with the keyboard from a row that was ticked', async () => {
        await compared();
        const box = within(rows()[1]).getByRole('checkbox');
        fireEvent.click(box);
        expect(box).not.toBeChecked();
        expect(screen.getByRole('grid')).toHaveFocus();
        fireEvent.keyDown(document.activeElement!, {key: 'ArrowDown'});
        expect(selected()).toBe(2);
    });

    it('moves and selects rows from the keyboard', async () => {
        await compared();
        const grid = screen.getByRole('grid');
        fireEvent.keyDown(grid, {key: 'End'});
        expect(rows()[2]).toHaveAttribute('aria-selected', 'true');
        const box = () => within(rows()[2]).getByRole('checkbox');
        expect(box()).not.toBeChecked();
        fireEvent.keyDown(grid, {key: ' '});
        expect(box()).toBeChecked();
        fireEvent.keyDown(grid, {key: 'Home'});
        fireEvent.keyDown(grid, {key: 'ArrowDown'});
        expect(rows()[1]).toHaveAttribute('aria-selected', 'true');
    });

    it('selects or clears every row shown', async () => {
        await compared();
        const all = screen.getByRole<HTMLInputElement>('checkbox', {
            name: 'dataCompare.includeAll',
        });
        expect(all.indeterminate).toBe(true);
        fireEvent.click(all);
        expect(
            rows().every((row) => within(row).getByRole<HTMLInputElement>('checkbox').checked),
        ).toBe(true);
        fireEvent.click(all);
        expect(
            rows().some((row) => within(row).getByRole<HTMLInputElement>('checkbox').checked),
        ).toBe(false);
    });

    it('says when the settings no longer match the result', async () => {
        await compared();
        expect(screen.queryByText('dataCompare.stale')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('checkbox', {name: 'dataCompare.ignoreCase'}));
        expect(screen.getByText('dataCompare.stale')).toBeInTheDocument();
        await waitFor(() => expect(runButton()).toBeEnabled());
        fireEvent.click(runButton());
        await waitFor(() =>
            expect(screen.queryByText('dataCompare.stale')).not.toBeInTheDocument(),
        );
        expect(requests('run_data_compare').at(-1)).toMatchObject({options: {ignoreCase: true}});
    });

    it('makes no script from a result the setup has left behind', async () => {
        await compared();
        expect(scriptButton()).toBeEnabled();
        fireEvent.click(screen.getByRole('button', {name: 'dataCompare.swap'}));
        expect(scriptButton()).toBeDisabled();
        // What is shown is still the old comparison, asked for as such.
        expect(screen.getByText('Warehouse · public.customers')).toHaveTextContent(
            'dataCompare.target',
        );
        fireEvent.click(screen.getByRole('button', {name: /dataCompare\.kind\.delete/}));
        await waitFor(() => expect(rows()).toHaveLength(2));
        expect(requests('get_data_compare_rows').at(-1)).toMatchObject({
            compare: result().reference,
        });

        // Next to the progress of the new comparison it would pass for its result.
        setup({result: new Promise(() => {})});
        await waitFor(() => expect(runButton()).toBeEnabled());
        fireEvent.click(runButton());
        expect(requests('run_data_compare').at(-1)).toMatchObject({targetConnectionId: 'live'});
        expect(screen.queryByRole('grid')).not.toBeInTheDocument();
    });

    it('keeps the result on screen, without its script, while it is made again', async () => {
        await compared();
        setup({result: new Promise(() => {})});
        fireEvent.click(runButton());
        expect(screen.getByRole('grid')).toBeInTheDocument();
        expect(scriptButton()).toBeDisabled();
    });

    it('reads a filter when it is finished, not at every key', async () => {
        setup();
        render(<Harness initial={base} />);
        await waitFor(() => expect(runButton()).toBeEnabled());
        const before = requests('plan_data_compare').length;
        const filter = screen.getByRole('textbox', {
            name: 'dataCompare.sideField dataCompare.source|dataCompare.filter',
        });
        fireEvent.change(filter, {target: {value: 'id > 1'}});
        expect(requests('plan_data_compare')).toHaveLength(before);
        fireEvent.keyDown(filter, {key: 'Enter'});
        await waitFor(() =>
            expect(requests('plan_data_compare').at(-1)).toMatchObject({sourceFilter: 'id > 1'}),
        );
    });

    describe('when a filter is left with a click on Compare', () => {
        const warned = plan({warnings: [{code: 'filterCanWrite', column: 'Some DB'}]});
        const text = 'dataCompare.issue.filterCanWrite filterCanWrite|Some DB';

        /** Edits the filter and clicks, with the check of it still to come. */
        async function clicked(value = 'f(id) > 1') {
            let answer!: (value: DataComparePlan) => void;
            let fail!: (failure: Error) => void;
            const plan = new Promise<DataComparePlan>((resolve, reject) => {
                answer = resolve;
                fail = reject;
            });
            setup({plan});
            const filter = screen.getByRole('textbox', {
                name: 'dataCompare.sideField dataCompare.source|dataCompare.filter',
            });
            fireEvent.change(filter, {target: {value}});
            fireEvent.blur(filter);
            // A disabled button would ignore the click, and prove nothing.
            expect(runButton()).toBeEnabled();
            fireEvent.click(runButton());
            await act(async () => {});
            expect(requests('run_data_compare')).toHaveLength(0);
            return {
                answer: (value: DataComparePlan) => act(async () => answer(value)),
                fail: () => act(async () => fail(new Error('no such column'))),
            };
        }

        beforeEach(() => setup());

        async function open() {
            const view = render(<Harness initial={base} />);
            await waitFor(() => expect(runButton()).toBeEnabled());
            return view;
        }

        it('runs once the filter is checked', async () => {
            await open();
            await (await clicked()).answer(plan());
            await waitFor(() => expect(requests('run_data_compare')).toHaveLength(1));
            expect(requests('run_data_compare')[0]).toMatchObject({sourceFilter: 'f(id) > 1'});
        });

        it('shows first that the filter could write', async () => {
            await open();
            await (await clicked()).answer(warned);
            expect(screen.getByText(text)).toBeInTheDocument();
            expect(requests('run_data_compare')).toHaveLength(0);
            fireEvent.click(runButton());
            await waitFor(() => expect(requests('run_data_compare')).toHaveLength(1));
        });

        it('does not stop for a warning that is on screen already', async () => {
            setup({plan: warned});
            await open();
            expect(screen.getByText(text)).toBeInTheDocument();
            await (await clicked()).answer(warned);
            await waitFor(() => expect(requests('run_data_compare')).toHaveLength(1));
        });

        it('does not run what the check refuses', async () => {
            await open();
            await (await clicked()).answer(plan({issues: [{code: 'noKey'}]}));
            expect(requests('run_data_compare')).toHaveLength(0);
        });

        it('does not run when the check fails', async () => {
            await open();
            await (await clicked('nope > 1')).fail();
            expect(screen.getByText('no such column')).toBeInTheDocument();
            expect(requests('run_data_compare')).toHaveLength(0);
        });

        it('does not run for a tab that was closed meanwhile', async () => {
            const {unmount} = await open();
            const {answer} = await clicked();
            unmount();
            await answer(plan());
            expect(requests('run_data_compare')).toHaveLength(0);
        });
    });

    it('shows progress and can be stopped', async () => {
        let finish!: (value: DataCompareResult) => void;
        setup({result: new Promise<DataCompareResult>((resolve) => (finish = resolve))});
        render(<Harness initial={base} />);
        await waitFor(() => expect(runButton()).toBeEnabled());
        fireEvent.click(runButton());
        const {compareId} = requests('run_data_compare')[0];
        await waitFor(() => expect(mocks.updateTab).toHaveBeenCalledWith('tab', {isLoading: true}));
        act(() =>
            reportCompareProgress({
                compare_id: compareId,
                phase: 'reading',
                source_rows: 1_200,
                target_rows: 900,
                differences: 4,
            }),
        );
        expect(screen.getByText(/dataCompare\.progress 1,200\|900\|4/)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'dataCompare.stop'}));
        expect(mocks.call).toHaveBeenCalledWith('cancel_data_compare', {compareId});
        await act(async () => finish(result({compareId, status: 'cancelled'})));
        expect(screen.getByText('dataCompare.cancelled')).toBeInTheDocument();
        await waitFor(() =>
            expect(mocks.updateTab).toHaveBeenLastCalledWith('tab', {isLoading: false}),
        );
    });

    it('reports what was left out', async () => {
        await compared({
            result: result({
                counts: {
                    ...result().counts,
                    nullKeys: 2,
                    duplicateKeys: 1,
                    outsideFilter: 5,
                    skipped: 4,
                    insert: 900,
                },
                duplicateSample: ['7', 'a'],
            }),
        });
        expect(screen.getByText('dataCompare.nullKeys 2')).toBeInTheDocument();
        expect(screen.getByText('dataCompare.duplicateKeys 1|7, a')).toBeInTheDocument();
        expect(screen.getByText('dataCompare.outsideFilter 5')).toBeInTheDocument();
        expect(screen.getByText('dataCompare.skipped 4')).toBeInTheDocument();
        expect(screen.getByText('dataCompare.kept 3|902')).toBeInTheDocument();
    });

    it('repeats what the comparison warned about, once', async () => {
        const required = {code: 'requiredColumnMissing', column: 'vat'};
        await compared({
            plan: plan({warnings: [required]}),
            result: result({warnings: [required, {code: 'partialValues', column: 'photo'}]}),
        });
        expect(
            screen.getByText('dataCompare.issue.partialValues partialValues|photo'),
        ).toBeInTheDocument();
        expect(screen.getAllByText(/^dataCompare\.issue\.requiredColumnMissing/)).toHaveLength(1);
    });

    it('warns that deletes reach other rows', async () => {
        await compared({
            result: result({
                warnings: [{code: 'deletesLeftOut'}, {code: 'deletesReach', column: 'orders'}],
            }),
        });
        expect(screen.getByText(/^dataCompare\.issue\.deletesLeftOut/)).toBeInTheDocument();
        expect(
            screen.getByText('dataCompare.issue.deletesReach deletesReach|orders'),
        ).toBeInTheDocument();
    });

    it('warns that updates reach other rows, or that nobody knows', async () => {
        await compared({
            result: result({
                warnings: [
                    {code: 'deletesUnknown'},
                    {code: 'updatesLeftOut', column: 'code'},
                    {code: 'updatesReach', column: 'orders'},
                ],
            }),
        });
        for (const [code, column] of [
            ['deletesUnknown', ''],
            ['updatesLeftOut', 'code'],
            ['updatesReach', 'orders'],
        ]) {
            const text = `dataCompare.issue.${code} ${code}|${column}`;
            expect(screen.getByText(text.trim())).toBeInTheDocument();
        }
    });

    it('says when nothing differs, and offers no script', async () => {
        await compared({
            result: result({
                counts: {...result().counts, insert: 0, update: 0, delete: 0},
                kept: 0,
            }),
        });
        expect(screen.getByText('dataCompare.noDifferences 10')).toBeInTheDocument();
        expect(screen.queryByRole('button', {name: 'dataCompare.script.create'})).toBeNull();
    });

    it.each(['unsupportedDialect', 'readOnlyDriver', 'uncertainKey'] as const)(
        'explains why there is no script (%s)',
        async (script) => {
            await compared({result: result({script})});
            expect(screen.getByText(`dataCompare.noScript.${script}`)).toBeInTheDocument();
            expect(screen.queryByRole('button', {name: 'dataCompare.script.create'})).toBeNull();
            expect(within(screen.getByRole('grid')).queryByRole('checkbox')).toBeNull();
        },
    );

    it('opens the script on the target, in its schema', async () => {
        await compared();
        fireEvent.click(screen.getByRole('button', {name: 'dataCompare.script.create'}));
        expect(await screen.findByTestId('sql')).toHaveTextContent('BEGIN; X; COMMIT;');
        fireEvent.click(screen.getByRole('button', {name: 'dataCompare.script.open'}));
        await waitFor(() => expect(mocks.openConsole).toHaveBeenCalled());
        expect(mocks.openConsole).toHaveBeenCalledWith({
            connectionId: 'pg',
            tab: {
                title: 'dataCompare.script.tabTitle customers',
                query: 'BEGIN; X; COMMIT;',
                schema: 'public',
            },
        });
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    // The connection can have another database once the script is opened.
    it.each([
        ['live', '', 'crm', 'Live · crm.customers', {schema: 'crm'}],
        [
            'pg',
            'public',
            'old',
            'Warehouse · old.public.customers',
            {schema: 'public', database: 'old'},
        ],
        ['file', '', '/data/old.db', 'File · customers', {}],
    ])(
        'opens the script on the database that was read (%s)',
        async (connectionId, schema, targetDatabase, title, expected) => {
            const reference = {...result().reference, targetDatabase};
            const target = {connectionId, schema, table: 'customers'};
            await compared({result: result({reference})}, withSide(base, 'target', target));
            expect(screen.getByText(title)).toBeInTheDocument();
            fireEvent.click(scriptButton());
            await screen.findByTestId('sql');
            fireEvent.click(screen.getByRole('button', {name: 'dataCompare.script.open'}));
            await waitFor(() => expect(mocks.openConsole).toHaveBeenCalled());
            const {
                title: _title,
                query: _query,
                transactionMode: _mode,
                ...place
            } = mocks.openConsole.mock.calls[0][0].tab;
            expect(place).toEqual(expected);
        },
    );

    it('leaves the commit to the user where the driver has manual commit', async () => {
        await compared(
            {},
            withSide(base, 'target', {
                connectionId: 'staging',
                database: 'two',
                schema: '',
                table: 'customers',
            }),
        );
        expect(screen.getByText('Staging · two.customers')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', {name: 'dataCompare.script.create'}));
        await screen.findByText('dataCompare.script.manualCommit');
        fireEvent.click(screen.getByRole('button', {name: 'dataCompare.script.open'}));
        await waitFor(() => expect(mocks.openConsole).toHaveBeenCalled());
        expect(mocks.openConsole.mock.calls[0][0]).toEqual({
            connectionId: 'staging',
            tab: {
                title: 'dataCompare.script.tabTitle customers',
                query: 'X;',
                transactionMode: 'manual',
                // A flat multi-database tab keeps its database there.
                schema: 'two',
            },
        });
    });

    it('keeps the result of a tab that was unmounted', async () => {
        const {unmount} = await compared();
        unmount();
        render(<Harness initial={base} />);
        expect(await screen.findByRole('grid')).toBeInTheDocument();
        expect(requests('run_data_compare')).toHaveLength(1);
    });
});
