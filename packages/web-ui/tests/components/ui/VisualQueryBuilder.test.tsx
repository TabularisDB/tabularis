import {act, fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {VisualQueryBuilder} from '@/components/ui/VisualQueryBuilder';
import {EditorProvider} from '@/contexts/EditorProvider';
import {useEditor} from '@/hooks/useEditor';
import type {Tab} from '@/types/editor';
import type {DriverCapabilities} from '@/types/plugins';

const {database, client} = vi.hoisted(() => ({
    database: {
        activeConnectionId: 'first',
        connectionDataMap: {},
        activeDriver: 'plugin',
        activeCapabilities: null as Pick<
            DriverCapabilities,
            'sql_dialect' | 'identifier_quote'
        > | null,
        activeSchema: 'public',
        selectedDatabases: [],
        schemaDataMap: {public: {tables: [{name: 'users'}, {name: 'orders'}]}},
    },
    client: {call: vi.fn(), subscribe: async () => () => undefined},
}));
vi.mock('lucide-react', async (original) => original());
vi.mock('@/hooks/useDatabase', () => ({useDatabase: () => database}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => client}));
vi.mock('@/hooks/useMediaQuery', () => ({useViewportLayout: () => 'compact'}));
vi.mock('@/hooks/useTheme', () => ({
    useTheme: () => ({currentTheme: {colors: {border: {default: 'currentColor'}}}}),
}));
vi.mock('react-i18next', () => ({useTranslation: () => ({t: (key: string) => key})}));

function Builders() {
    const {tabs, activeTab, addTab, closeTab, reopenClosedTab} = useEditor();
    return (
        <>
            {activeTab && <button onClick={() => addTab({type: 'query_builder'})}>New</button>}
            <button onClick={() => activeTab && closeTab(activeTab.id)}>Close</button>
            <button onClick={reopenClosedTab}>Reopen</button>
            <output>{activeTab?.query}</output>
            {tabs
                .filter((tab) => tab.type === 'query_builder')
                .map((tab) => (
                    <VisualQueryBuilder key={tab.id} tab={tab} isVisible={tab === activeTab} />
                ))}
        </>
    );
}

const editor = () => (
    <EditorProvider>
        <Builders />
    </EditorProvider>
);
const click = (name: string) => fireEvent.click(screen.getByText(name));
const addTable = (name: string) => {
    click('queryBuilder.settings');
    click('queryBuilder.addTable');
    fireEvent.click(screen.getByRole('option', {name}));
};
const saves = (): Tab[][] =>
    client.call.mock.calls
        .filter(([command]) => command === 'save_editor_preferences')
        .map(([, payload]) =>
            payload.preferences.tabs.filter((tab: Tab) => tab.type === 'query_builder'),
        );
const sql = (table: string) => `SELECT\n  *\nFROM\n  "public"."${table}" t1`;

beforeEach(() => {
    database.activeConnectionId = 'first';
    database.activeDriver = 'plugin';
    database.activeCapabilities = null;
    client.call
        .mockReset()
        .mockImplementation(async (command: string) =>
            command === 'get_columns' ? [{name: 'id', data_type: 'int'}] : undefined,
        );
});

describe('query builder editor preferences', () => {
    it.each([undefined, {nodes: [], edges: []}])(
        'preserves SQL restored with graph %j',
        async (flowState) => {
            const query = 'SELECT id FROM "public"."users" WHERE id = 7';
            client.call.mockResolvedValueOnce({
                tabs: [
                    {id: 'saved', connectionId: 'first', type: 'query_builder', query, flowState},
                ],
                active_tab_id: 'saved',
            });
            render(editor());
            await screen.findByText('queryBuilder.settings');
            expect(screen.getByRole('status').textContent).toBe(query);
            await waitFor(() => {
                const saved = saves().flat();
                expect(saved.length).toBeGreaterThan(0);
                expect(saved.every((tab) => tab.query === query)).toBe(true);
            });
            click('modifyColumn.sqlPreview');
            expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toBe(query);
            fireEvent.click(screen.getByLabelText('common.close'));
            click('toolbar.apply');
            expect(screen.getByRole('status')).toBeEmptyDOMElement();
            expect(saves().at(-1)?.[0]).toMatchObject({
                query: '',
                flowState: {nodes: [], edges: []},
            });
        },
    );

    const flowState = {
        nodes: [
            {
                id: 'users',
                type: 'table',
                position: {x: 0, y: 0},
                data: {
                    label: 'users',
                    schema: 'public',
                    selectedColumns: {},
                    columns: [{name: 'id', type: 'int'}],
                },
            },
        ],
        edges: [],
    };

    const mysql = 'SELECT\n  *\nFROM\n  `public`.`users` t1';
    it.each([mysql, `${mysql}\nLIMIT 2`, sql('users')])(
        'checks restored SQL %j against the delayed MySQL manifest',
        async (query) => {
            database.activeDriver = '';
            client.call.mockResolvedValueOnce({
                tabs: [
                    {id: 'saved', connectionId: 'first', type: 'query_builder', query, flowState},
                ],
                active_tab_id: 'saved',
            });
            const {rerender} = render(editor());
            await waitFor(() => expect(screen.getByRole('status').textContent).toBe(query));
            expect(screen.queryByText('toolbar.apply')).toBeNull();

            database.activeDriver = 'plugin';
            database.activeCapabilities = {sql_dialect: 'mysql', identifier_quote: '`'};
            rerender(editor());
            expect(screen.getByRole('status').textContent).toBe(query);
            expect(
                saves()
                    .flat()
                    .every((tab) => tab.query === query),
            ).toBe(true);
            if (query !== mysql) {
                expect(screen.getByText('queryBuilder.restoreMismatch')).toBeInTheDocument();
                click('toolbar.apply');
            }
            expect(screen.queryByText('queryBuilder.restoreMismatch')).toBeNull();
            expect(screen.getByRole('status').textContent).toBe(mysql);
            click('queryBuilder.settings');
            fireEvent.change(screen.getByRole('spinbutton', {name: 'LIMIT'}), {
                target: {value: '5'},
            });
            expect(screen.getByRole('status').textContent).toBe(`${mysql}\nLIMIT 5`);
        },
    );

    it('requires confirmation before rebuilding legacy SQL that the saved graph cannot reproduce', async () => {
        const query = `${sql('users')}\nWHERE\n  t1.id > 1\nLIMIT 2`;
        client.call.mockResolvedValueOnce({
            tabs: [{id: 'legacy', connectionId: 'first', type: 'query_builder', query, flowState}],
            active_tab_id: 'legacy',
        });
        render(editor());
        fireEvent.click(await screen.findByText('modifyColumn.sqlPreview'));
        expect(screen.getByRole('dialog').querySelector('pre')?.textContent).toBe(query);
        fireEvent.click(screen.getByLabelText('common.close'));
        expect(
            saves()
                .flat()
                .every((tab) => tab.query === query),
        ).toBe(true);
        expect(screen.getByText('queryBuilder.restoreMismatch')).toBeInTheDocument();
        click('toolbar.apply');
        expect(screen.getByRole('status').textContent).toBe(sql('users'));
    });

    it('restores an unfinished HAVING condition even before it contributes SQL', async () => {
        render(editor());
        fireEvent.click(await screen.findByText('New'));
        addTable('users');
        await screen.findByText('t1 · users');
        fireEvent.click(screen.getByLabelText('toolbar.addFilter'));
        fireEvent.click(screen.getByLabelText('WHERE'));
        fireEvent.click(screen.getByRole('option', {name: 't1.id'}));
        fireEvent.click(screen.getByLabelText('HAVING'));
        expect(screen.getByRole('status').textContent).toBe(sql('users'));
        click('Close');
        click('Reopen');
        click('queryBuilder.settings');
        expect(screen.getByLabelText('HAVING')).toBeChecked();
        fireEvent.change(screen.getByLabelText('dataGrid.setToValueLabel'), {target: {value: '1'}});
        expect(screen.getByRole('status').textContent).toBe(`${sql('users')}\nHAVING\n  t1.id = 1`);
        click('t1 · users');
        click('common.delete · users');
        expect(screen.getByRole('status')).toBeEmptyDOMElement();
        expect(screen.queryByLabelText('HAVING')).toBeNull();
    });

    it.each(['immediately', 'after saving'])(
        'reopens the graph %s and persists deliberate clearing',
        async (when) => {
            render(editor());
            fireEvent.click(await screen.findByText('New'));
            addTable('users');
            await screen.findByText('t1 · users');
            if (when === 'after saving') {
                await waitFor(() => expect(saves().at(-1)?.[0].flowState?.nodes).toHaveLength(1));
            }
            click('Close');
            click('Reopen');
            expect(screen.getByRole('status').textContent).toBe(sql('users'));
            expect(saves().at(-1)?.[0].flowState?.nodes).toHaveLength(1);
            click('queryBuilder.settings');
            click('t1 · users');
            click('common.delete · users');
            expect(saves().at(-1)?.[0]).toMatchObject({
                query: '',
                flowState: {nodes: [], edges: []},
            });
        },
    );

    it('survives switching connections right after adding to a previously empty graph', async () => {
        client.call.mockResolvedValueOnce({
            tabs: [
                {
                    id: 'empty',
                    connectionId: 'first',
                    type: 'query_builder',
                    query: '',
                    flowState: {nodes: [], edges: []},
                },
            ],
            active_tab_id: 'empty',
        });
        const {rerender} = render(editor());
        await screen.findByText('queryBuilder.settings');
        addTable('orders');
        await screen.findByText('t1 · orders');
        database.activeConnectionId = 'second';
        rerender(editor());
        await screen.findByText('New');
        database.activeConnectionId = 'first';
        rerender(editor());
        expect(screen.getByRole('status').textContent).toBe(sql('orders'));
        expect(saves().at(-1)?.[0].flowState?.nodes).toHaveLength(1);
    });

    it('keeps delayed column responses on the owning tab', async () => {
        let finish!: (columns: {name: string}[]) => void;
        const pending = new Promise((resolve) => {
            finish = resolve;
        });
        render(editor());
        fireEvent.click(await screen.findByText('New'));
        client.call.mockReturnValueOnce(pending);
        addTable('users');
        click('New');
        addTable('orders');
        await screen.findByText('t1 · orders');
        await act(async () => finish([{name: 'id'}]));
        expect(screen.getByRole('status').textContent).toBe(sql('orders'));
        expect(
            saves()
                .at(-1)
                ?.map((tab) => [tab.query, tab.flowState?.nodes[0].data.label]),
        ).toEqual([
            [sql('users'), 'users'],
            [sql('orders'), 'orders'],
        ]);
    });
});
