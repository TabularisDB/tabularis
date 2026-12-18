import {fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import userEvent from '@testing-library/user-event';
import {SchemaDiagramPage} from '@/pages/SchemaDiagramPage';
import type {Tab} from '@/types/editor';
import {VisualQueryBuilder} from '@/components/ui/VisualQueryBuilder';
import {SchemaDiagram} from '@/components/ui/SchemaDiagram';
import {MEDIA_QUERIES} from '@/utils/responsive';
import {dragState} from '@/utils/dragState';

const mocks = vi.hoisted(() => ({
    viewport: 'compact',
    database: {} as Record<string, unknown>,
    updateTab: vi.fn(),
    getSchema: vi.fn(),
    showAlert: vi.fn(),
    client: {call: vi.fn()},
    params: new URLSearchParams(),
}));
vi.mock('lucide-react', async (original) => original());
vi.mock('react-i18next', () => {
    const t = (key: string) => key;
    return {useTranslation: () => ({t})};
});
vi.mock('@/contexts/DatabaseProvider', () => ({
    DatabaseProvider: ({children}: {children: React.ReactNode}) => children,
}));
vi.mock('@/contexts/EditorProvider', () => ({
    EditorProvider: ({children}: {children: React.ReactNode}) => children,
}));
vi.mock('@/hooks/useEditor', () => ({
    useEditor: () => ({getSchema: mocks.getSchema, updateTab: mocks.updateTab}),
}));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({
        activeConnectionId: 'connection',
        connectionDataMap: {},
        activeDriver: 'plugin',
        activeSchema: 'shop',
        activeCapabilities: {identifier_quote: '[', sql_dialect: 'mssql', schemas: true},
        tables: [],
        selectedDatabases: [],
        schemaDataMap: {shop: {tables: [{name: 'users'}, {name: 'orders'}]}},
        ...mocks.database,
    }),
}));
vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({
        currentTheme: {
            colors: {
                border: {default: '#000000'},
                accent: {primary: '#000000'},
                bg: {base: '#ffffff'},
            },
        },
    }),
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => mocks.client}));
vi.mock('@/hooks/useAlert', () => ({useAlert: () => ({showAlert: mocks.showAlert})}));
vi.mock('@/hooks/useSettings', () => ({useSettings: () => ({settings: {}})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({usePlatformCapabilities: () => ({})}));
vi.mock('react-router-dom', () => ({useSearchParams: () => [mocks.params]}));

const button = (name: string) =>
    screen.queryByLabelText(name, {selector: 'button'}) ?? screen.getByRole('button', {name});
const click = (name: string) => fireEvent.click(button(name));
const choose = (name: string, label: string) => {
    click(name);
    fireEvent.click(screen.getByRole('option', {name: label}));
};
const escape = () => fireEvent.keyDown(window, {key: 'Escape'});
const tab = {id: 'builder', connectionId: 'connection', query: '', type: 'query_builder'} as Tab;
const builder = (visible = true) => <VisualQueryBuilder tab={tab} isVisible={visible} />;
const tables = [
    {name: 'users', columns: [{name: 'id', data_type: 'int', is_pk: true}], foreign_keys: []},
    {
        name: 'orders',
        columns: [{name: 'user.id', data_type: 'int'}],
        foreign_keys: [{name: 'fk', column_name: 'user.id', ref_table: 'users', ref_column: 'id'}],
    },
    {name: 'unrelated', columns: [], foreign_keys: []},
];

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('matchMedia', (query: string) =>
        Object.assign(new EventTarget(), {
            matches:
                query === MEDIA_QUERIES.wide
                    ? mocks.viewport === 'wide'
                    : query === MEDIA_QUERIES.intermediate && mocks.viewport !== 'compact',
        }),
    );
    mocks.viewport = 'compact';
    mocks.database = {};
    mocks.params = new URLSearchParams();
    mocks.getSchema.mockResolvedValue(tables);
    mocks.client.call.mockImplementation(
        async (command: string, payload?: {tableName?: string}) => {
            if (command === 'get_local_relationships') return {relationships: []};
            if (command === 'get_schemas') return ['shop', 'audit'];
            return tables.find((table) => table.name === payload?.tableName)?.columns;
        },
    );
});

afterEach(() => vi.unstubAllGlobals());

it.each(['schema', 'builder'])(
    'limits %s touch gestures to the pan and zoom layer',
    async (kind) => {
        render(
            kind === 'schema' ? (
                <SchemaDiagram connectionId="connection" refreshTrigger={0} />
            ) : (
                builder()
            ),
        );
        const canvas = screen.getByTestId('rf__wrapper');
        if (kind === 'schema') await within(canvas).findByText('orders');
        const pane = canvas.querySelector(':scope > .react-flow__renderer > .react-flow__pane')!;
        const viewport = pane.querySelector<HTMLElement>('.react-flow__viewport')!;
        expect(canvas).toHaveClass(String.raw`[&>.react-flow\_\_renderer]:touch-none`);
        const controls = canvas.querySelectorAll('.react-flow__controls button');
        expect(controls.length).toBeGreaterThanOrEqual(3);
        for (const control of controls) {
            expect(control.closest('.touch-none, .react-flow__renderer')).toBeNull();
            expect(fireEvent.touchMove(control)).toBe(true);
        }

        const touch = (identifier: number, clientX: number) => ({identifier, clientX, clientY: 20});
        const start = [touch(1, 20)];
        const initial = viewport.style.transform;
        fireEvent.touchStart(pane, {touches: start, changedTouches: start});
        const moved = [touch(1, 40)];
        fireEvent.touchMove(pane, {touches: moved, changedTouches: moved});
        expect(viewport.style.transform).not.toBe(initial);
        const second = touch(2, 60);
        fireEvent.touchStart(pane, {touches: [...moved, second], changedTouches: [second]});
        const spread = touch(2, 80);
        fireEvent.touchMove(pane, {touches: [...moved, spread], changedTouches: [spread]});
        expect(viewport.style.transform).toContain('scale(2)');
        fireEvent.touchEnd(pane, {touches: [], changedTouches: [...moved, spread]});
        expect(fireEvent.touchMove(canvas.parentElement!)).toBe(true);
    },
);

describe('VisualQueryBuilder touch controls', () => {
    it('builds the same SQL without dragging and keeps query and viewport across rotation and tab changes', async () => {
        const {rerender, container} = render(builder());
        const canvas = screen.getByTestId('rf__wrapper');
        expect(screen.queryByRole('dialog')).toBeNull();
        click('queryBuilder.settings');
        expect(canvas).not.toContainElement(screen.getByRole('dialog'));
        choose('queryBuilder.addTable', 'users');
        await screen.findByText('t1 · users');
        choose('queryBuilder.addTable', 'orders');
        await screen.findByText('t2 · orders');
        expect(mocks.client.call).toHaveBeenCalledWith('get_columns', {
            connectionId: 'connection',
            schema: 'shop',
            tableName: 'orders',
        });
        choose('tableRowTransfer.sourceColumn', 't1.id');
        choose('tableRowTransfer.targetColumn', 't2.user.id');
        choose('queryBuilder.joinType', 'LEFT');
        click('queryBuilder.addJoin');
        fireEvent.click(screen.getByText('t1 · users'));
        fireEvent.click(screen.getByRole('checkbox', {name: 't1.id'}));
        click('toolbar.addFilter');
        choose('WHERE', 't1.id');
        choose('queryBuilder.operator', '>');
        fireEvent.change(screen.getByLabelText('dataGrid.setToValueLabel'), {
            target: {value: '3'},
        });
        click('queryBuilder.addGrouping');
        choose('GROUP BY', 't1.id');
        click('queryBuilder.addSorting');
        choose('ORDER BY', 't1.id');
        choose('queryBuilder.sortDirection', 'DESC ↓');
        fireEvent.change(screen.getByRole('spinbutton', {name: 'LIMIT'}), {
            target: {value: '10'},
        });
        const sql =
            'SELECT\n  t1.id\nFROM\n  [shop].[users] t1\nLEFT JOIN [shop].[orders] t2 ON t1.id = t2.[user.id]\nWHERE\n  t1.id > 3\nGROUP BY\n  t1.id\nORDER BY\n  t1.id DESC\nLIMIT 10';
        expect(mocks.updateTab).toHaveBeenCalledWith(
            'builder',
            expect.objectContaining({query: sql}),
        );
        click('common.close');
        click('erDiagram.zoomIn');
        const viewport = container.querySelector<HTMLElement>('.react-flow__viewport')!;
        const transform = viewport.style.transform;
        expect(transform).not.toContain('scale(1)');
        mocks.viewport = 'intermediate';
        rerender(builder());
        click('modifyColumn.sqlPreview');
        expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toBe(sql);
        escape();
        mocks.viewport = 'wide';
        rerender(builder());
        expect(button('WHERE')).toHaveTextContent('t1.id');
        expect(screen.getByLabelText('dataGrid.setToValueLabel')).toHaveValue('3');
        mocks.viewport = 'compact';
        rerender(builder());
        click('queryBuilder.settings');
        click('queryBuilder.addTable');
        expect(screen.getByRole('listbox')).toBeInTheDocument();
        rerender(builder(false));
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(screen.queryByRole('dialog')).toBeNull();
        rerender(builder());
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(screen.getByTestId('rf__wrapper')).toBe(canvas);
        expect(viewport.style.transform).toBe(transform);
        click('modifyColumn.sqlPreview');
        expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toBe(sql);
        container.style.display = 'none';
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(mocks.updateTab.mock.calls.every(([id]) => id === tab.id)).toBe(true);
    });

    it('keeps each mounted graph and its state writes with the owning tab', async () => {
        const other = {...tab, id: 'other'};
        const both = (first: boolean) => (
            <>
                {builder(first)}
                <VisualQueryBuilder tab={other} isVisible={!first} />
            </>
        );
        const {rerender} = render(both(true));
        click('queryBuilder.settings');
        choose('queryBuilder.addTable', 'users');
        await screen.findByText('t1 · users');
        rerender(both(false));
        expect(screen.queryByRole('dialog')).toBeNull();
        click('queryBuilder.settings');
        expect(screen.queryByText('t1 · users')).toBeNull();
        choose('queryBuilder.addTable', 'orders');
        await screen.findByText('t1 · orders');
        await waitFor(() =>
            expect(mocks.updateTab).toHaveBeenCalledWith('other', {
                query: expect.stringContaining('[orders]'),
                flowState: {
                    nodes: [
                        expect.objectContaining({data: expect.objectContaining({label: 'orders'})}),
                    ],
                    edges: [],
                    settings: expect.any(Object),
                },
            }),
        );
        for (const [id, patch] of mocks.updateTab.mock.calls) {
            if (patch.query)
                expect(patch.query).toContain(id === 'builder' ? '[users]' : '[orders]');
        }
        rerender(both(true));
        click('queryBuilder.settings');
        expect(screen.getByText('t1 · users')).toBeInTheDocument();
    });

    it.each(['nested', 'schema-only'])(
        'offers selected schemas in one %s database',
        async (layout) => {
            const schemaDataMap = {
                public: {isLoaded: true, tables: []},
                sales: {isLoaded: true, tables: [{name: 'users'}]},
                archive: {isLoaded: true, tables: [{name: 'users'}]},
                other: {isLoaded: true, tables: [{name: 'orders'}]},
            };
            const selectSchemas = (selectedSchemas: string[]) => {
                mocks.database = {
                    activeSchema: 'sales',
                    ...(layout === 'nested'
                        ? {
                              selectedDatabases: ['tenant'],
                              nestedDatabaseDataMap: {
                                  tenant: {selectedSchemas, schemaDataMap, activeSchema: 'public'},
                              },
                          }
                        : {selectedSchemas, schemaDataMap}),
                };
            };
            selectSchemas(['public', 'sales']);
            const {rerender} = render(builder());
            click('queryBuilder.settings');
            for (const [index, schema] of ['sales', 'archive'].entries()) {
                if (index === 1) {
                    selectSchemas(['public', 'sales', 'archive']);
                    rerender(builder());
                }
                click('queryBuilder.addTable');
                expect(screen.queryAllByRole('option')).toHaveLength(index + 1);
                fireEvent.click(
                    screen.getByRole('option', {name: index ? 'archive.users' : 'users'}),
                );
                await screen.findByText(`t${index + 1} · users`);
                expect(mocks.client.call).toHaveBeenLastCalledWith('get_columns', {
                    connectionId: 'connection',
                    tableName: 'users',
                    schema,
                    ...(layout === 'nested' && {database: 'tenant'}),
                });
            }
            choose('tableRowTransfer.sourceColumn', 't1.id');
            choose('tableRowTransfer.targetColumn', 't2.id');
            click('queryBuilder.addJoin');
            click('common.close');
            click('modifyColumn.sqlPreview');
            expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toContain(
                'FROM\n  [sales].[users] t1\nINNER JOIN [archive].[users] t2 ON t1.id = t2.id',
            );
        },
    );

    it('keeps focus in settings when the focused action is removed or disabled', async () => {
        const user = userEvent.setup();
        const background = vi.fn();
        render(
            <>
                <button onClick={background}>Console</button>
                {builder()}
            </>,
        );
        await user.click(button('queryBuilder.settings'));
        const sheet = screen.getByRole('dialog');
        const activate = async (name: string) => {
            button(name).focus();
            await user.keyboard('{Enter}');
            expect(sheet).toContainElement(document.activeElement);
            await user.tab({shift: true});
            expect(sheet).toContainElement(document.activeElement);
            await user.tab();
            expect(sheet).toContainElement(document.activeElement);
        };
        await user.keyboard('{Tab}{Tab}{Enter}{Tab}{Tab}{Tab}{Tab}{Tab}');
        expect(button('toolbar.removeFilter')).toHaveFocus();
        await activate('toolbar.removeFilter');
        expect(button('toolbar.addFilter')).toHaveFocus();
        await user.keyboard('{Tab}{Enter}');
        expect(background).not.toHaveBeenCalled();
        expect(button('queryBuilder.removeGrouping')).toBeInTheDocument();
        click('queryBuilder.addSorting');
        await activate('queryBuilder.removeSorting');
        await activate('queryBuilder.removeGrouping');
        choose('queryBuilder.addTable', 'users');
        await screen.findByText('t1 · users');
        choose('queryBuilder.addTable', 'orders');
        await screen.findByText('t2 · orders');
        choose('tableRowTransfer.sourceColumn', 't1.id');
        choose('tableRowTransfer.targetColumn', 't2.user.id');
        await activate('queryBuilder.addJoin');
        await activate('queryBuilder.removeJoin');
        for (const name of ['orders', 'users']) {
            fireEvent.click(screen.getByText(new RegExp(`· ${name}$`, 'u'), {selector: 'summary'}));
            await activate(`common.delete · ${name}`);
        }
    });

    it('offers loaded flat databases even when the first is empty and scopes same-name tables', async () => {
        mocks.database = {
            activeCapabilities: {
                file_based: false,
                schemas: false,
                identifier_quote: '`',
                sql_dialect: 'mysql',
            },
            activeSchema: 'sales',
            selectedDatabases: ['empty', 'sales', 'archive'],
            databaseDataMap: {
                empty: {isLoaded: true, tables: []},
                sales: {isLoaded: true, tables: [{name: 'users'}]},
                archive: {isLoaded: true, tables: [{name: 'users'}]},
            },
        };
        render(builder());
        click('queryBuilder.settings');
        for (const [index, schema] of ['sales', 'archive'].entries()) {
            choose('queryBuilder.addTable', `${schema}.users`);
            await screen.findByText(`t${index + 1} · users`);
            expect(mocks.client.call).toHaveBeenLastCalledWith('get_columns', {
                connectionId: 'connection',
                tableName: 'users',
                schema,
            });
        }
        choose('tableRowTransfer.sourceColumn', 't1.id');
        choose('tableRowTransfer.targetColumn', 't2.id');
        click('queryBuilder.addJoin');
        click('common.close');
        click('modifyColumn.sqlPreview');
        expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toContain(
            'FROM\n  `sales`.`users` t1\nINNER JOIN `archive`.`users` t2 ON t1.id = t2.id',
        );
    });

    it('keeps the short table label and database scope for one flat database', async () => {
        mocks.database = {
            activeCapabilities: {file_based: false, schemas: false},
            selectedDatabases: ['sales'],
            databaseDataMap: {sales: {isLoaded: true, tables: [{name: 'orders'}]}},
        };
        render(builder());
        click('queryBuilder.settings');
        choose('queryBuilder.addTable', 'orders');
        await screen.findByText('t1 · orders');
        expect(mocks.client.call).toHaveBeenCalledWith('get_columns', {
            connectionId: 'connection',
            tableName: 'orders',
            schema: 'sales',
        });
    });

    it('keeps the explicit nested database and schema for column requests', async () => {
        mocks.database = {
            selectedDatabases: ['default', 'tenant'],
            nestedDatabaseDataMap: {tenant: {schemaDataMap: {data: {tables: [{name: 'users'}]}}}},
        };
        render(<VisualQueryBuilder tab={{...tab, database: 'tenant', schema: 'data'}} isVisible />);
        click('queryBuilder.settings');
        choose('queryBuilder.addTable', 'users');
        await screen.findByText('t1 · users');
        expect(mocks.client.call).toHaveBeenCalledWith('get_columns', {
            connectionId: 'connection',
            tableName: 'users',
            schema: 'data',
            database: 'tenant',
        });
    });

    it.each(['sheet', 'canvas'])(
        'keeps column ownership when deleting a table from the %s',
        async (from) => {
            mocks.database = {
                schemaDataMap: {
                    shop: {tables: [{name: 'users'}, {name: 'orders'}, {name: 'sales'}]},
                },
            };
            mocks.client.call.mockImplementation(async (command: string) => {
                if (command === 'get_local_relationships') return {relationships: []};
                if (command === 'get_schemas') return ['shop', 'audit'];
                return [{name: 'id'}, {name: 'user.id'}];
            });
            const {rerender} = render(builder());
            click('queryBuilder.settings');
            for (const [index, name] of ['users', 'orders', 'sales'].entries()) {
                choose('queryBuilder.addTable', name);
                await screen.findByText(`t${index + 1} · ${name}`);
            }
            choose('tableRowTransfer.sourceColumn', from === 'sheet' ? 't1.id' : 't3.user.id');
            choose('tableRowTransfer.targetColumn', 't2.id');
            click('toolbar.addFilter');
            choose('WHERE', 't1.id');
            fireEvent.change(screen.getByLabelText('dataGrid.setToValueLabel'), {
                target: {value: '1'},
            });
            click('queryBuilder.addGrouping');
            choose('GROUP BY', 't2.user.id');
            click('queryBuilder.addSorting');
            choose('ORDER BY', 't3.id');
            click('common.close');
            if (from === 'sheet') {
                click('queryBuilder.settings');
                fireEvent.click(screen.getByText('t1 · users'));
                click('common.delete · users');
                expect(button('queryBuilder.addJoin')).toBeDisabled();
                choose('queryBuilder.addTable', 'users');
                await screen.findByText('t3 · users');
                expect(button('queryBuilder.addJoin')).toBeDisabled();
            } else {
                mocks.viewport = 'wide';
                rerender(builder());
                fireEvent.click(screen.getAllByTitle('Delete Table')[0]);
                expect(button('tableRowTransfer.sourceColumn')).toHaveTextContent('t2.user.id');
                expect(button('tableRowTransfer.targetColumn')).toHaveTextContent('t1.id');
                click('queryBuilder.addJoin');
            }
            expect(button('GROUP BY')).toHaveTextContent('t1.user.id');
            expect(button('ORDER BY')).toHaveTextContent('t2.id');
            click('common.close');
            click('modifyColumn.sqlPreview');
            const sql = screen.getByRole('dialog').querySelector('pre')?.textContent;
            expect(sql).not.toContain('WHERE');
            expect(sql).toContain('GROUP BY\n  t1.[user.id]\nORDER BY\n  t2.id ASC');
            if (from === 'canvas') expect(sql).toContain('JOIN [shop].[sales]');
        },
    );

    it('lets only the top sheet recover focus and releases Tab when the builders hide', async () => {
        const user = userEvent.setup();
        const panes = (visible: boolean) => (
            <>
                <button>Console</button>
                {builder(visible)}
                <VisualQueryBuilder tab={{...tab, id: 'other'}} isVisible={visible} />
            </>
        );
        const {rerender} = render(panes(true));
        await user.click(screen.getAllByText('queryBuilder.settings')[0]);
        fireEvent.click(screen.getAllByText('modifyColumn.sqlPreview')[1]);
        const top = screen.getByRole('dialog', {name: 'modifyColumn.sqlPreview'});
        await user.click(within(top).getByRole('heading'));
        await user.tab();
        expect(top).toContainElement(document.activeElement);
        await user.keyboard('{Escape}');
        expect(top).not.toBeInTheDocument();
        const settings = screen.getByRole('dialog');
        await user.click(screen.getByText('WHERE'));
        await user.tab();
        expect(settings).toContainElement(document.activeElement);
        rerender(panes(false));
        expect(screen.queryByRole('dialog')).toBeNull();
        await user.tab();
        expect(screen.getByText('Console')).toHaveFocus();
    });

    it.each(['Add table', 'Aggregation', 'Search'])(
        'does not delete the selection from the desktop %s menu',
        async (menu) => {
            const user = userEvent.setup();
            mocks.viewport = 'wide';
            if (menu === 'Search') {
                const others = Array.from({length: 20}, (_, i) => ({name: `other${i}`}));
                mocks.database = {schemaDataMap: {shop: {tables: [{name: 'users'}, ...others]}}};
            }
            render(builder());
            choose('queryBuilder.addTable', 'users');
            const node = (await screen.findByText('users')).closest<HTMLElement>(
                '.react-flow__node',
            )!;
            node.focus();
            await user.keyboard('{Enter}');
            expect(node).toHaveClass('selected');
            if (menu === 'Aggregation') fireEvent.click(screen.getByTitle('Column options'));
            await user.click(button(menu === 'Aggregation' ? menu : 'queryBuilder.addTable'));
            const control = screen.getByRole(menu === 'Search' ? 'combobox' : 'listbox');
            expect(control).toHaveFocus();
            await user.keyboard('{Backspace}');
            expect(control).toHaveFocus();
            expect(node).toBeInTheDocument();
            expect(node).toHaveClass('selected');
            expect(mocks.updateTab).not.toHaveBeenCalledWith(
                tab.id,
                expect.objectContaining({query: ''}),
            );
        },
    );

    it('retains desktop drop and sidebar controls, closing portaled menus on hide', async () => {
        mocks.viewport = 'wide';
        const {container} = render(builder());
        expect(button('queryBuilder.addTable')).toBeInTheDocument();
        dragState.start('users', 'public');
        try {
            fireEvent.pointerUp(screen.getByTestId('rf__wrapper'), {clientX: 100, clientY: 80});
        } finally {
            dragState.clear();
        }
        await screen.findByText('t1 · users');
        expect(mocks.client.call).toHaveBeenCalledWith('get_columns', {
            connectionId: 'connection',
            schema: 'public',
            tableName: 'users',
        });
        click('queryBuilder.addTable');
        container.hidden = true;
        await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    });
});

describe('SchemaDiagram touch controls', () => {
    it.each([
        ['mouse', 'intermediate', 2],
        ['keyboard', 'intermediate', 13],
        ['touch', 'compact', 13],
        ['mouse', 'wide', 2],
    ] as const)(
        'keeps the %s schema picker in front when rotating to %s',
        async (input, layout, count) => {
            const user = userEvent.setup();
            mocks.viewport = 'wide';
            mocks.params = new URLSearchParams('connectionId=connection&database=org&schema=shop');
            const schemas = ['shop', 'next', ...Array.from({length: count - 2}, (_, i) => `s${i}`)];
            mocks.client.call.mockImplementation(async (command: string) => {
                if (command === 'get_local_relationships') return {relationships: []};
                if (command === 'get_schemas') return schemas;
                return [];
            });
            const {rerender} = render(<SchemaDiagramPage />);
            await screen.findByText('orders');
            const canvas = screen.getByTestId('rf__wrapper');
            const legend = button('erDiagram.legend');
            const schema = button('sidebar.schemas');
            if (input === 'keyboard') {
                legend.focus();
                await user.keyboard('{Enter}');
                await user.tab({shift: true});
                await user.tab({shift: true});
                expect(schema).toHaveFocus();
                await user.keyboard('{Enter}');
            } else if (input === 'touch') {
                for (const target of [legend, schema])
                    await user.pointer({keys: '[TouchA]', target});
            } else {
                await user.click(legend);
                await user.click(schema);
            }
            const picker = screen.getByRole(count > 10 ? 'combobox' : 'listbox');
            expect(picker).toHaveFocus();
            expect(legend).toHaveAttribute('aria-expanded', 'true');
            mocks.viewport = layout;
            rerender(<SchemaDiagramPage />);
            expect(screen.queryByRole('dialog')).toBeNull();
            expect(picker).toHaveFocus();
            await user.keyboard('{Escape}');
            expect(picker).not.toBeInTheDocument();
            expect(schema).toHaveFocus();
            expect(legend).toHaveAttribute('aria-expanded', String(layout === 'wide'));
            if (layout === 'wide') await user.keyboard('{Escape}');
            else {
                await user.click(legend);
                expect(button('common.close')).toHaveFocus();
                mocks.viewport = 'wide';
                rerender(<SchemaDiagramPage />);
                expect(screen.queryByRole('dialog')).toBeNull();
                expect(legend).toHaveFocus();
            }
            expect(legend).toHaveAttribute('aria-expanded', 'false');
            expect(schema).toHaveTextContent('shop');
            expect(screen.getByTestId('rf__wrapper')).toBe(canvas);
            expect(mocks.getSchema).toHaveBeenCalledExactlyOnceWith(
                'connection',
                undefined,
                'shop',
                'org',
            );
        },
    );

    it('does not promote a wide legend over the table locator and its own menu', async () => {
        const user = userEvent.setup();
        mocks.viewport = 'wide';
        mocks.params = new URLSearchParams('connectionId=connection&database=org&schema=shop');
        mocks.client.call.mockImplementation(async (command: string) => {
            if (command === 'get_local_relationships') return {relationships: []};
            if (command === 'get_schemas') return ['shop', 'next'];
            return [];
        });
        const {rerender} = render(<SchemaDiagramPage />);
        await screen.findByText('orders');
        const canvas = screen.getByTestId('rf__wrapper');
        const trigger = button('erDiagram.focusOnTable');
        await user.click(button('erDiagram.legend'));
        await user.click(trigger);
        const locator = screen.getByRole('dialog');
        const select = button('sidebar.tables');
        await user.click(select);
        await user.click(screen.getByRole('option', {name: 'orders'}));
        await user.click(select);
        const menu = screen.getByRole('listbox');
        mocks.viewport = 'compact';
        rerender(<SchemaDiagramPage />);
        expect(screen.getByRole('dialog')).toBe(locator);
        expect(menu).toHaveFocus();
        await user.keyboard('{Escape}');
        expect(menu).not.toBeInTheDocument();
        expect(select).toHaveFocus();
        expect(select).toHaveTextContent('orders');
        await user.keyboard('{Escape}');
        expect(locator).not.toBeInTheDocument();
        expect(trigger).toHaveFocus();
        mocks.viewport = 'wide';
        rerender(<SchemaDiagramPage />);
        expect(button('erDiagram.legend')).toHaveAttribute('aria-expanded', 'false');
        expect(screen.getByText('erDiagram.focusedOn: orders')).toBeInTheDocument();
        expect(button('sidebar.schemas')).toHaveTextContent('shop');
        expect(screen.getByTestId('rf__wrapper')).toBe(canvas);
        expect(mocks.getSchema).toHaveBeenCalledOnce();
    });

    it('does not delete diagram nodes from the page schema picker', async () => {
        const user = userEvent.setup();
        mocks.params = new URLSearchParams('connectionId=connection&schema=shop');
        mocks.client.call.mockImplementation(async (command: string) => {
            if (command === 'get_local_relationships') return {relationships: []};
            if (command === 'get_schemas') return ['shop', 'audit'];
            return [];
        });
        render(<SchemaDiagramPage />);
        const node = (await screen.findByText('orders')).closest<HTMLElement>('.react-flow__node')!;
        node.focus();
        await user.keyboard('{Enter}');
        expect(node).toHaveClass('selected');
        await user.click(button('sidebar.schemas'));
        expect(screen.getByRole('listbox')).toHaveFocus();
        await user.keyboard('{Backspace}');
        expect(node).toBeInTheDocument();
        expect(node).toHaveClass('selected');
    });

    it('keeps the schema unchanged after tabbing from static legend text', async () => {
        const user = userEvent.setup();
        mocks.params = new URLSearchParams('connectionId=connection&schema=shop');
        mocks.client.call.mockImplementation(async (command: string) => {
            if (command === 'get_local_relationships') return {relationships: []};
            if (command === 'get_schemas') return ['shop', 'audit'];
            return [];
        });
        render(<SchemaDiagramPage />);
        await screen.findByText('orders');
        for (const shift of [false, true]) {
            await user.click(button('erDiagram.legend'));
            await user.click(screen.getByText('erDiagram.primaryKey'));
            await user.tab({shift});
            expect.soft(button('common.close')).toHaveFocus();
            await user.keyboard('{Enter}{ArrowDown}{Enter}');
            expect(button('sidebar.schemas')).toHaveTextContent('shop');
            expect(mocks.getSchema).toHaveBeenCalledOnce();
            if (screen.queryByRole('dialog')) await user.keyboard('{Escape}');
        }
    });

    it('isolates Backspace in sheets and their menus without disabling canvas deletion', async () => {
        const user = userEvent.setup();
        const {rerender} = render(<SchemaDiagram connectionId="connection" refreshTrigger={0} />);
        const node = (await screen.findByText('orders')).closest<HTMLElement>('.react-flow__node')!;
        node.focus();
        await user.keyboard('{Enter}');
        expect(node).toHaveClass('selected');
        for (const trigger of ['erDiagram.legend', 'erDiagram.focusOnTable']) {
            await user.click(button(trigger));
            expect(button('common.close')).toHaveFocus();
            await user.keyboard('{Backspace}');
            if (trigger === 'erDiagram.legend') {
                await user.click(screen.getByText('erDiagram.primaryKey'));
                await user.keyboard('{Backspace}');
            } else {
                await user.click(button('sidebar.tables'));
                await user.keyboard('{Backspace}{Escape}');
            }
            expect(screen.getByRole('dialog')).toBeInTheDocument();
            await user.keyboard('{Escape}');
            expect(node).toBeInTheDocument();
            expect(node).toHaveClass('selected');
        }
        await user.click(button('erDiagram.export'));
        expect(screen.getByText('erDiagram.exportMarkdown')).toBeInTheDocument();
        await user.keyboard('{Backspace}{Escape}');
        expect(node).toBeInTheDocument();
        expect(node).toHaveClass('selected');
        mocks.viewport = 'wide';
        rerender(<SchemaDiagram connectionId="connection" refreshTrigger={0} />);
        node.focus();
        await user.keyboard('{Backspace}');
        await waitFor(() => expect(node).not.toBeInTheDocument());
    });

    it.each([2, 20])('contains keyboard focus across the portal for %i tables', async (count) => {
        const user = userEvent.setup();
        mocks.params = new URLSearchParams('connectionId=connection&database=main&schema=shop');
        mocks.client.call.mockImplementation(async (command: string) => {
            if (command === 'get_local_relationships') return {relationships: []};
            if (command === 'get_schemas') return ['shop', 'audit'];
            return [];
        });
        mocks.getSchema.mockResolvedValue(
            Array.from({length: count}, (_, index) => ({
                name: `table_${index}`,
                columns: [],
                foreign_keys: [],
            })),
        );
        const {unmount} = render(<SchemaDiagramPage />);
        await screen.findByText('table_0');
        const trigger = button('erDiagram.focusOnTable');
        await user.click(trigger);
        const close = button('common.close');
        const select = button('sidebar.tables');
        expect(close).toHaveFocus();
        await user.tab();
        expect(select).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(screen.getByRole(count > 10 ? 'combobox' : 'listbox')).toHaveFocus();
        await user.tab();
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(close).toHaveFocus();
        await user.tab({shift: true});
        expect(select).toHaveFocus();
        await user.keyboard('{Enter}');
        await user.tab({shift: true});
        expect(close).toHaveFocus();
        await user.tab();
        await user.keyboard('{Enter}{ArrowDown}{Enter}');
        expect(button('sidebar.schemas')).toHaveTextContent('shop');
        expect(mocks.getSchema).toHaveBeenCalledTimes(1);
        await user.keyboard('{Enter}{Escape}');
        expect(select).toHaveFocus();
        expect(screen.queryByRole('listbox')).toBeNull();
        await user.keyboard('{Escape}');
        expect(trigger).toHaveFocus();
        await user.click(trigger);
        await user.tab();
        await user.keyboard('{Enter}');
        unmount();
        expect(screen.queryByRole('listbox')).toBeNull();
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('drops a missing focus on schema change and leaves browser zoom shortcuts alone', async () => {
        const {rerender} = render(
            <SchemaDiagram connectionId="connection" schema="shop" refreshTrigger={0} />,
        );
        const canvas = screen.getByTestId('rf__wrapper');
        await within(canvas).findByText('orders');
        click('erDiagram.focusOnTable');
        choose('sidebar.tables', 'orders');
        escape();
        expect(fireEvent.keyDown(window, {key: '+', ctrlKey: true})).toBe(true);
        expect(fireEvent.keyDown(window, {key: '-'})).toBe(false);
        mocks.getSchema.mockResolvedValue([tables[2]]);
        rerender(<SchemaDiagram connectionId="connection" schema="logs" refreshTrigger={0} />);
        await within(canvas).findByText('unrelated');
        expect(screen.queryByRole('button', {name: 'erDiagram.showAllTables'})).toBeNull();
        click('erDiagram.export');
        expect(screen.getByText('erDiagram.exportMarkdown')).toBeInTheDocument();
        canvas.parentElement!.hidden = true;
        await waitFor(() => expect(screen.queryByText('erDiagram.exportMarkdown')).toBeNull());
        expect(fireEvent.keyDown(window, {key: '-'})).toBe(true);
    });

    it('inspects related tables, keeps the surviving canvas and closes sheets on hide', async () => {
        const diagram = () => <SchemaDiagram connectionId="connection" refreshTrigger={0} />;
        const {rerender, container} = render(diagram());
        const canvas = screen.getByTestId('rf__wrapper');
        await within(canvas).findByText('unrelated');
        button('erDiagram.legend').focus();
        click('erDiagram.legend');
        expect(button('common.close')).toHaveFocus();
        expect(screen.getByRole('dialog')).toHaveTextContent('erDiagram.primaryKey');
        escape();
        expect(button('erDiagram.legend')).toHaveFocus();
        click('erDiagram.focusOnTable');
        choose('sidebar.tables', 'orders');
        expect(screen.getByRole('dialog')).toHaveTextContent('erDiagram.foreignKey: users.id');
        expect(within(canvas).queryByText('unrelated')).toBeNull();
        click('common.close');
        const viewport = container.querySelector<HTMLElement>('.react-flow__viewport')!;
        const initialTransform = viewport.style.transform;
        click('erDiagram.zoomOut');
        expect(viewport.style.transform).not.toBe(initialTransform);
        click('erDiagram.fitView');
        click('erDiagram.zoomIn');
        const transform = viewport.style.transform;
        mocks.viewport = 'intermediate';
        rerender(diagram());
        mocks.viewport = 'wide';
        rerender(diagram());
        expect(screen.getByTestId('rf__wrapper')).toBe(canvas);
        expect(viewport.style.transform).toBe(transform);
        expect(screen.getByText('erDiagram.focusedOn: orders')).toBeInTheDocument();
        expect(mocks.getSchema).toHaveBeenCalledTimes(1);
        mocks.viewport = 'compact';
        rerender(diagram());
        click('erDiagram.focusOnTable');
        click('sidebar.tables');
        escape();
        expect(screen.getByRole('dialog')).toBeInTheDocument();
        click('sidebar.tables');
        container.style.visibility = 'hidden';
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(screen.queryByRole('listbox')).toBeNull();
        container.style.visibility = 'visible';
        await screen.findByRole('button', {name: 'erDiagram.legend'});
        click('erDiagram.showAllTables');
        expect(within(canvas).getByText('unrelated')).toBeInTheDocument();
    });
});
