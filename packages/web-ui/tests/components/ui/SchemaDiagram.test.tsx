import {useState, type ReactNode} from 'react';
import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {Edge, Node} from '@xyflow/react';
import type {TableSchema} from '@/types/editor';

const mocks = vi.hoisted(() => ({
    getSchema: vi.fn(),
    showAlert: vi.fn(),
    downloadTextFile: vi.fn(),
    // Hook results must keep their identity across renders: the diagram lists
    // them as effect dependencies, so fresh objects would reload it forever.
    reactFlow: {fitView: () => {}, zoomIn: () => {}, zoomOut: () => {}},
    searchParams: new URLSearchParams(),
    settings: {settings: {}},
    platform: {},
    clientCall: vi.fn(),
    client: {} as {call: (...args: unknown[]) => unknown},
}));
mocks.client.call = (...args: unknown[]) => mocks.clientCall(...args);

// React Flow measures the DOM and draws on a canvas, neither of which jsdom
// supports. Render each node as a button wired to the same handlers instead,
// so the test can see which tables are on screen and focus one of them.
vi.mock('@xyflow/react', () => ({
    ReactFlowProvider: ({children}: {children: ReactNode}) => <>{children}</>,
    ReactFlow: ({
        nodes,
        edges,
        onNodeContextMenu,
        children,
    }: {
        nodes: Node[];
        edges: Edge[];
        onNodeContextMenu: (event: React.MouseEvent, node: Node) => void;
        children?: ReactNode;
    }) => (
        <div>
            {nodes.map((node) => (
                <button
                    key={node.id}
                    type="button"
                    data-testid={`node-${node.id}`}
                    onContextMenu={(event) => onNodeContextMenu(event, node)}
                >
                    {node.id}
                </button>
            ))}
            {edges.map((edge) => (
                <div
                    key={edge.id}
                    data-testid={`edge-${edge.id}`}
                    data-local={String(Boolean(edge.data?.isLocal))}
                    data-dasharray={String(edge.style?.strokeDasharray ?? '')}
                />
            ))}
            {children}
        </div>
    ),
    Background: () => null,
    Controls: ({children}: {children?: ReactNode}) => <div>{children}</div>,
    ControlButton: ({children}: {children?: ReactNode}) => <div>{children}</div>,
    MiniMap: () => null,
    Handle: () => null,
    Position: {Top: 'top', Bottom: 'bottom', Left: 'left', Right: 'right'},
    useNodesState: (initial: Node[]) => {
        const [nodes, setNodes] = useState(initial);
        return [nodes, setNodes, () => {}];
    },
    useEdgesState: (initial: Edge[]) => {
        const [edges, setEdges] = useState(initial);
        return [edges, setEdges, () => {}];
    },
    useReactFlow: () => mocks.reactFlow,
}));

vi.mock('@xyflow/react/dist/style.css', () => ({}));

// The shared setup mock only covers a subset of icons; the diagram toolbar and
// menus need the real ones.
vi.mock('lucide-react', async (importOriginal) => await importOriginal());

vi.mock('react-i18next', () => {
    const t = (key: string) => key;
    return {useTranslation: () => ({t})};
});

vi.mock('react-router-dom', () => ({
    useSearchParams: () => [mocks.searchParams],
}));

vi.mock('@/hooks/useEditor', () => ({
    useEditor: () => ({getSchema: mocks.getSchema}),
}));

vi.mock('@/hooks/useAlert', () => ({
    useAlert: () => ({showAlert: mocks.showAlert}),
}));

vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => mocks.settings,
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

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => mocks.platform,
}));

vi.mock('@/hooks/useTabularisClient', () => ({
    useTabularisClient: () => mocks.client,
}));

vi.mock('@/utils/fileDownloads', () => ({
    downloadTextFile: mocks.downloadTextFile,
}));

import {SchemaDiagram} from '@/components/ui/SchemaDiagram';

const column = (name: string, data_type: string, is_pk = false) => ({
    name,
    data_type,
    is_pk,
    is_nullable: !is_pk,
    is_auto_increment: false,
});

const SCHEMA: TableSchema[] = [
    {
        name: 'users',
        columns: [column('id', 'int', true), column('email', 'varchar')],
        foreign_keys: [],
    },
    {
        name: 'orders',
        columns: [column('id', 'int', true), column('user_id', 'int')],
        foreign_keys: [
            {name: 'fk_orders_user', column_name: 'user_id', ref_table: 'users', ref_column: 'id'},
        ],
    },
    {
        name: 'audit_log',
        columns: [column('id', 'int', true)],
        foreign_keys: [],
    },
];

describe('SchemaDiagram Markdown export', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getSchema.mockResolvedValue(SCHEMA);
        mocks.downloadTextFile.mockResolvedValue(true);
    });

    it('exports every loaded table even while one table is focused', async () => {
        render(<SchemaDiagram connectionId="conn-1" refreshTrigger={0} schema="public" />);

        await screen.findByTestId('node-audit_log');

        // Focusing users hides audit_log, which has no relationship to it.
        fireEvent.contextMenu(screen.getByTestId('node-users'));
        fireEvent.click(screen.getByText('erDiagram.focusOnTable'));
        await waitFor(() => expect(screen.queryByTestId('node-audit_log')).toBeNull());

        fireEvent.click(screen.getByRole('button', {name: /erDiagram\.export$/}));
        fireEvent.click(screen.getByText('erDiagram.exportMarkdown'));

        await waitFor(() => expect(mocks.downloadTextFile).toHaveBeenCalledTimes(1));
        const [, request] = mocks.downloadTextFile.mock.calls[0];

        expect(request.fileName).toMatch(/^schema_\d{4}-\d{2}-\d{2}\.md$/);
        expect(request.mimeType).toBe('text/markdown');
        expect(request.filters).toEqual([{name: 'Markdown', extensions: ['md']}]);

        const headings = (request.contents as string)
            .split('\n')
            .filter((line) => line.startsWith('### '));
        expect(headings).toEqual(['### audit_log', '### orders', '### users']);
        expect(request.contents).toContain('Scope: public');
        expect(request.contents).toContain('Covers the 3 tables loaded in the ER diagram.');
        expect(request.contents).toContain('| orders | user_id | users | id |');

        await waitFor(() =>
            expect(mocks.showAlert).toHaveBeenCalledWith('erDiagram.exportSuccess', {
                kind: 'info',
            }),
        );
    });

    it('does not report success when the save dialog is cancelled', async () => {
        mocks.downloadTextFile.mockResolvedValue(false);
        render(<SchemaDiagram connectionId="conn-1" refreshTrigger={0} />);

        await screen.findByTestId('node-users');
        fireEvent.click(screen.getByRole('button', {name: /erDiagram\.export$/}));
        fireEvent.click(screen.getByText('erDiagram.exportMarkdown'));

        await waitFor(() => expect(mocks.downloadTextFile).toHaveBeenCalledTimes(1));
        expect(mocks.downloadTextFile.mock.calls[0][1].contents).not.toContain('Scope:');
        expect(mocks.showAlert).not.toHaveBeenCalled();
    });
});

describe('SchemaDiagram HTML export', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getSchema.mockResolvedValue(SCHEMA);
        mocks.downloadTextFile.mockResolvedValue(true);
    });

    it('exports a data dictionary with notes and comments next to the Markdown export', async () => {
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'get_schema_notes') {
                return {
                    projectNote: '',
                    includeInAiContext: false,
                    notes: [{schema: 'public', table: 'orders', note: 'Placed by <customers>'}],
                };
            }
            if (command === 'get_tables') return [{name: 'users', comment: 'People who sign in'}];
            throw new Error(`unexpected ${command}`);
        });
        render(<SchemaDiagram connectionId="conn-1" refreshTrigger={0} schema="public" />);

        await screen.findByTestId('node-users');
        fireEvent.click(screen.getByRole('button', {name: /erDiagram\.export$/}));
        fireEvent.click(screen.getByText('erDiagram.exportHtml'));

        await waitFor(() => expect(mocks.downloadTextFile).toHaveBeenCalledTimes(1));
        const [, request] = mocks.downloadTextFile.mock.calls[0];
        expect(request.fileName).toMatch(/^schema_\d{4}-\d{2}-\d{2}\.html$/);
        expect(request.mimeType).toBe('text/html');
        expect(request.filters).toEqual([{name: 'HTML', extensions: ['html']}]);
        expect(mocks.clientCall).toHaveBeenCalledWith('get_schema_notes', {connectionId: 'conn-1'});
        expect(mocks.clientCall).toHaveBeenCalledWith('get_tables', {
            connectionId: 'conn-1',
            schema: 'public',
        });

        const doc = new DOMParser().parseFromString(request.contents as string, 'text/html');
        expect(doc.title).toBe('Data dictionary: public');
        expect([...doc.querySelectorAll('nav.toc a')].map((a) => a.textContent)).toEqual([
            'audit_log',
            'orders',
            'users',
        ]);
        expect(doc.body.textContent).toContain('Placed by <customers>');
        expect(doc.body.textContent).toContain('People who sign in');
        expect(doc.body.textContent).toContain('fk_orders_user');
        await waitFor(() =>
            expect(mocks.showAlert).toHaveBeenCalledWith('erDiagram.exportSuccess', {kind: 'info'}),
        );
    });

    it('still exports when the notes and table comments cannot be loaded', async () => {
        mocks.clientCall.mockRejectedValue(new Error('offline'));
        render(<SchemaDiagram connectionId="conn-1" refreshTrigger={0} />);

        await screen.findByTestId('node-users');
        fireEvent.click(screen.getByRole('button', {name: /erDiagram\.export$/}));
        fireEvent.click(screen.getByText('erDiagram.exportHtml'));

        await waitFor(() => expect(mocks.downloadTextFile).toHaveBeenCalledTimes(1));
        const contents = mocks.downloadTextFile.mock.calls[0][1].contents as string;
        expect(contents).toContain('<title>Data dictionary</title>');
        expect(contents).toContain('fk_orders_user');
    });
});

describe('SchemaDiagram after a failed reload', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.downloadTextFile.mockResolvedValue(true);
    });

    it('does not export the previous schema under the newly selected one', async () => {
        mocks.getSchema.mockResolvedValueOnce(SCHEMA).mockRejectedValueOnce(new Error('offline'));
        const {rerender} = render(
            <SchemaDiagram connectionId="conn-1" refreshTrigger={0} schema="public" />,
        );
        await screen.findByTestId('node-users');
        expect(screen.getByRole('button', {name: /erDiagram\.export$/})).not.toBeDisabled();

        rerender(<SchemaDiagram connectionId="conn-1" refreshTrigger={0} schema="sales" />);

        await waitFor(() =>
            expect(mocks.showAlert).toHaveBeenCalledWith('erDiagram.loadError', {kind: 'error'}),
        );
        await waitFor(() => expect(screen.queryByTestId('node-users')).toBeNull());
        expect(screen.getByRole('button', {name: /erDiagram\.export$/})).toBeDisabled();
        expect(mocks.downloadTextFile).not.toHaveBeenCalled();
    });
});

describe('SchemaDiagram Graphviz DOT export', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getSchema.mockResolvedValue(SCHEMA);
        mocks.downloadTextFile.mockResolvedValue(true);
    });

    it('exports all loaded tables and relationships as a Graphviz DOT file', async () => {
        render(<SchemaDiagram connectionId="conn-1" refreshTrigger={0} schema="public" />);

        await screen.findByTestId('node-audit_log');

        // Focusing users hides audit_log, which has no relationship to it.
        fireEvent.contextMenu(screen.getByTestId('node-users'));
        fireEvent.click(screen.getByText('erDiagram.focusOnTable'));
        await waitFor(() => expect(screen.queryByTestId('node-audit_log')).toBeNull());

        fireEvent.click(screen.getByRole('button', {name: /erDiagram\.export$/}));
        fireEvent.click(screen.getByText('erDiagram.exportDot'));

        await waitFor(() => expect(mocks.downloadTextFile).toHaveBeenCalledTimes(1));
        const [, request] = mocks.downloadTextFile.mock.calls[0];

        expect(request.fileName).toMatch(/^schema_\d{4}-\d{2}-\d{2}\.dot$/);
        expect(request.mimeType).toBe('text/vnd.graphviz');
        expect(request.filters).toEqual([{name: 'Graphviz DOT', extensions: ['dot']}]);

        const contents = request.contents as string;
        expect(contents).toContain('digraph schema {');
        expect(contents).toContain('node [shape=record];');
        expect(contents).toContain('audit_log [label="{audit_log|<id> id : int (PK)}"];');
        expect(contents).toContain('orders:user_id -> users:id;');

        await waitFor(() =>
            expect(mocks.showAlert).toHaveBeenCalledWith('erDiagram.exportSuccess', {
                kind: 'info',
            }),
        );
    });
});

describe('SchemaDiagram local relationships', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getSchema.mockResolvedValue(SCHEMA);
    });

    it('renders local relationship edges distinctly from physical FKs and drops stale ones on refresh', async () => {
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'get_local_relationships') {
                return {
                    relationships: [
                        {
                            id: 'local-1',
                            sourceSchema: 'public',
                            sourceTable: 'audit_log',
                            sourceColumn: 'id',
                            targetSchema: 'public',
                            targetTable: 'users',
                            targetColumn: 'id',
                            createdAt: '2026-01-01T00:00:00Z',
                            updatedAt: '2026-01-01T00:00:00Z',
                        },
                    ],
                };
            }
            throw new Error(`unexpected ${command}`);
        });

        const {rerender} = render(
            <SchemaDiagram connectionId="conn-1" refreshTrigger={0} schema="public" />,
        );

        const physicalEdge = await screen.findByTestId('edge-e-orders-user_id-users-id');
        expect(physicalEdge).toHaveAttribute('data-local', 'false');
        expect(physicalEdge).toHaveAttribute('data-dasharray', '');

        const localEdge = await screen.findByTestId('edge-local-local-1');
        expect(localEdge).toHaveAttribute('data-local', 'true');
        expect(localEdge).toHaveAttribute('data-dasharray', '6 4');

        // Simulate schema refresh where audit_log no longer exists
        mocks.getSchema.mockResolvedValue(SCHEMA.filter((t) => t.name !== 'audit_log'));
        rerender(<SchemaDiagram connectionId="conn-1" refreshTrigger={1} schema="public" />);

        await waitFor(() => expect(screen.queryByTestId('edge-local-local-1')).toBeNull());
        expect(screen.getByTestId('edge-e-orders-user_id-users-id')).toBeInTheDocument();
    });

    it('uses relationshipDatabase for scoping local relationships independently of getSchema database', async () => {
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'get_local_relationships') {
                return {
                    relationships: [
                        {
                            id: 'local-db-match',
                            database: 'app_db',
                            sourceSchema: 'public',
                            sourceTable: 'audit_log',
                            sourceColumn: 'id',
                            targetSchema: 'public',
                            targetTable: 'users',
                            targetColumn: 'id',
                            createdAt: '2026-01-01T00:00:00Z',
                            updatedAt: '2026-01-01T00:00:00Z',
                        },
                        {
                            id: 'local-db-other',
                            database: 'other_db',
                            sourceSchema: 'public',
                            sourceTable: 'audit_log',
                            sourceColumn: 'id',
                            targetSchema: 'public',
                            targetTable: 'users',
                            targetColumn: 'id',
                            createdAt: '2026-01-01T00:00:00Z',
                            updatedAt: '2026-01-01T00:00:00Z',
                        },
                    ],
                };
            }
            throw new Error(`unexpected ${command}`);
        });

        render(
            <SchemaDiagram
                connectionId="conn-1"
                refreshTrigger={0}
                schema="public"
                relationshipDatabase="app_db"
            />,
        );

        expect(await screen.findByTestId('edge-local-local-db-match')).toBeInTheDocument();
        expect(screen.queryByTestId('edge-local-local-db-other')).toBeNull();
    });

    it('rejects cross-schema local relationships whose target table only shares a name in the active schema', async () => {
        mocks.clientCall.mockImplementation(async (command: string) => {
            if (command === 'get_local_relationships') {
                return {
                    relationships: [
                        {
                            id: 'local-cross-schema',
                            sourceSchema: 'public',
                            sourceTable: 'audit_log',
                            sourceColumn: 'id',
                            targetSchema: 'archive',
                            targetTable: 'users',
                            targetColumn: 'id',
                            createdAt: '2026-01-01T00:00:00Z',
                            updatedAt: '2026-01-01T00:00:00Z',
                        },
                    ],
                };
            }
            throw new Error(`unexpected ${command}`);
        });

        render(<SchemaDiagram connectionId="conn-1" refreshTrigger={0} schema="public" />);
        await screen.findByTestId('node-users');
        expect(screen.queryByTestId('edge-local-local-cross-schema')).toBeNull();
    });
});
