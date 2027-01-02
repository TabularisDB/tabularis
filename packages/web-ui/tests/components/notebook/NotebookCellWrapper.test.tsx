import type {ComponentProps} from 'react';
import {act, fireEvent, render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {invoke} from '@tauri-apps/api/core';
import {parsePostgresJson} from '@tabularis/explain';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {NotebookCellWrapper} from '@/components/notebook/NotebookCellWrapper';
import {duplicateCell} from '@/utils/notebook';
import type {SqlCellEditor} from '@/components/notebook/SqlCellEditor';
import type {SqlCellResult} from '@/components/notebook/SqlCellResult';
import type {VisualExplainViewProps} from '@/components/explain/VisualExplainView';
import {chooseOption, openSelect, optionLabels} from '../../support/select';

vi.mock('@/hooks/useTabularisClient', () => import('../../support/tauriBackedHooks'));
vi.mock('@/hooks/usePlatformCapabilities', () => import('../../support/tauriBackedHooks'));
const database = vi.hoisted(() => ({
    getConnectionData: vi.fn(),
    capabilities: {explain: false},
}));
vi.mock('react-i18next', () => {
    const t = (key: string, options?: {refs?: string}) =>
        options?.refs ? `${key}: ${options.refs}` : key;
    return {useTranslation: () => ({t})};
});
vi.mock('lucide-react', () => vi.importActual('lucide-react'));
vi.mock('@/hooks/useDatabase', () => ({
    useDatabase: () => ({...database, connections: []}),
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {aiEnabled: false}}),
}));
vi.mock('@/hooks/useDrivers', () => ({
    useDrivers: () => ({allDrivers: []}),
}));
vi.mock('@/utils/driverUI', () => ({getConnectionIcon: () => null}));
vi.mock('@/components/notebook/CellNameAiButton', () => ({
    CellNameAiButton: () => null,
}));
vi.mock('@/components/notebook/CellHistoryPanel', () => ({
    CellHistoryPanel: () => null,
}));
vi.mock('@/components/notebook/MarkdownCell', () => ({
    MarkdownCell: () => <div data-testid="markdown">Markdown content</div>,
}));
vi.mock('@/components/notebook/SqlCellEditor', () => ({
    SqlCellEditor: (props: ComponentProps<typeof SqlCellEditor>) => (
        <textarea
            aria-label="SQL editor"
            readOnly
            value={props.content}
            data-schema={props.schema}
        />
    ),
}));
vi.mock('@/components/notebook/SqlCellResult', () => ({
    SqlCellResult: ({onRowCountCheckChange, sql}: ComponentProps<typeof SqlCellResult>) => (
        <button data-sql={sql} onClick={() => onRowCountCheckChange?.({kind: 'zero'})}>
            Expect no rows
        </button>
    ),
}));
vi.mock('@/components/explain/VisualExplainView', () => ({
    VisualExplainView: (props: VisualExplainViewProps) => (
        <section data-testid="explain-view">
            {props.plan && <div data-testid="plan">{props.plan.root.node_type}</div>}
            {props.error && <div role="alert">{props.error}</div>}
            {props.isLoading && <div data-testid="loading">Loading</div>}
        </section>
    ),
}));

const mockInvoke = vi.mocked(invoke);

function makeProps(): ComponentProps<typeof NotebookCellWrapper> {
    return {
        cell: {id: 'cell-2', type: 'sql', content: 'SELECT * FROM widgets'},
        index: 1,
        totalCells: 3,
        connectionId: 'cell-connection',
        activeSchema: 'analytics',
        onUpdate: vi.fn(),
        onDelete: vi.fn(),
        onMoveUp: vi.fn(),
        onMoveDown: vi.fn(),
        onRun: vi.fn(),
    };
}

async function settle() {
    await act(async () => {
        await Promise.resolve();
    });
}

describe('NotebookCellWrapper query plans', () => {
    beforeEach(() => {
        mockInvoke.mockReset().mockResolvedValue({
            kind: 'plan',
            plan: parsePostgresJson('[{"Plan":{"Node Type":"Result"}}]'),
        });
        database.capabilities = {explain: false};
        database.getConnectionData.mockReset().mockImplementation((id: string) => {
            if (id === 'not-loaded') return undefined;
            return {capabilities: {explain: id !== 'unsupported'}, driver: 'postgres'};
        });
    });

    it.each([
        {connectionId: 'cell-connection', activeExplain: false, hasToggle: true},
        {connectionId: 'unsupported', activeExplain: true, hasToggle: false},
        {connectionId: 'not-loaded', activeExplain: true, hasToggle: false},
    ])(
        'gates the toggle by $connectionId rather than active capabilities',
        async ({connectionId, activeExplain, hasToggle}) => {
            database.capabilities = {explain: activeExplain};
            render(<NotebookCellWrapper {...makeProps()} connectionId={connectionId} />);
            await settle();
            const toggle = screen.queryByRole('button', {name: 'editor.notebook.toggleQueryPlan'});
            if (hasToggle) expect(toggle).toHaveAttribute('aria-pressed', 'false');
            else expect(toggle).not.toBeInTheDocument();
            expect(database.getConnectionData).toHaveBeenCalledWith(connectionId);
            expect(mockInvoke).not.toHaveBeenCalled();
        },
    );

    it('persists visibility through onUpdate and reuses the plan after toggling off and on', async () => {
        const props = makeProps();
        const {rerender} = render(<NotebookCellWrapper {...props} />);
        const toggle = screen.getByRole('button', {name: 'editor.notebook.toggleQueryPlan'});
        fireEvent.click(toggle);
        expect(props.onUpdate).toHaveBeenCalledExactlyOnceWith({isQueryPlanVisible: true});
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(mockInvoke).not.toHaveBeenCalled();
        rerender(
            <NotebookCellWrapper {...props} cell={{...props.cell, isQueryPlanVisible: true}} />,
        );
        await settle();
        expect(toggle).toHaveAttribute('aria-pressed', 'true');
        expect(toggle).toHaveAccessibleName('editor.notebook.hideQueryPlan');
        expect(toggle).toHaveAttribute('title', 'editor.notebook.hideQueryPlan');
        expect(screen.getByTestId('plan')).toBeInTheDocument();
        expect(mockInvoke).toHaveBeenCalledTimes(1);
        fireEvent.click(toggle);
        expect(props.onUpdate).toHaveBeenLastCalledWith({isQueryPlanVisible: false});
        rerender(
            <NotebookCellWrapper {...props} cell={{...props.cell, isQueryPlanVisible: false}} />,
        );
        await settle();
        expect(screen.queryByTestId('explain-view')).not.toBeInTheDocument();
        fireEvent.click(toggle);
        expect(props.onUpdate).toHaveBeenLastCalledWith({isQueryPlanVisible: true});
        rerender(
            <NotebookCellWrapper {...props} cell={{...props.cell, isQueryPlanVisible: true}} />,
        );
        await settle();
        expect(screen.getByTestId('plan')).toBeInTheDocument();
        expect(mockInvoke).toHaveBeenCalledTimes(1);
        expect(props.onRun).not.toHaveBeenCalled();
    });

    it('persists hiding from the inline section header through the same onUpdate path', async () => {
        const props = makeProps();
        const {rerender} = render(
            <NotebookCellWrapper {...props} cell={{...props.cell, isQueryPlanVisible: true}} />,
        );
        await settle();
        fireEvent.click(screen.getByRole('button', {name: 'editor.notebook.sectionQueryPlan'}));
        expect(props.onUpdate).toHaveBeenCalledExactlyOnceWith({isQueryPlanVisible: false});
        rerender(
            <NotebookCellWrapper {...props} cell={{...props.cell, isQueryPlanVisible: false}} />,
        );
        await settle();
        const toggle = screen.getByRole('button', {name: 'editor.notebook.toggleQueryPlan'});
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(toggle).toHaveAttribute('title', 'editor.notebook.toggleQueryPlan');
        expect(screen.queryByTestId('explain-view')).not.toBeInTheDocument();
        expect(mockInvoke).toHaveBeenCalledTimes(1);
    });

    it('never offers a query plan or run button for markdown even with persisted visibility', async () => {
        const props = makeProps();
        render(
            <NotebookCellWrapper
                {...props}
                cell={{...props.cell, type: 'markdown', isQueryPlanVisible: true}}
            />,
        );
        await settle();
        expect(screen.getByTestId('markdown')).toBeInTheDocument();
        expect(
            screen.queryByRole('button', {name: 'editor.notebook.toggleQueryPlan'}),
        ).not.toBeInTheDocument();
        expect(
            screen.queryByRole('button', {name: 'editor.notebook.runCell'}),
        ).not.toBeInTheDocument();
        expect(screen.queryByTestId('explain-view')).not.toBeInTheDocument();
        expect(mockInvoke).not.toHaveBeenCalled();
    });

    it.each(['reporting', undefined])(
        'forwards resolved SQL and effective schema %s into the real explain hook',
        async (activeSchema) => {
            const props = makeProps();
            const raw = 'SELECT * FROM {{cell_1}}';
            const sql = 'WITH cell_1 AS (SELECT 42 AS id) SELECT * FROM cell_1';
            render(
                <NotebookCellWrapper
                    {...props}
                    activeSchema={activeSchema}
                    cell={{
                        ...props.cell,
                        content: raw,
                        schema: 'stored-schema',
                        isQueryPlanVisible: true,
                    }}
                    explainQuery={{sql, unresolvedRefs: []}}
                />,
            );
            await settle();
            expect(screen.getByRole('textbox', {name: 'SQL editor'})).toHaveValue(raw);
            expect(mockInvoke).toHaveBeenCalledExactlyOnceWith('explain_query_plan', {
                connectionId: 'cell-connection',
                query: sql,
                schema: activeSchema ?? undefined,
                analyze: false,
                database: undefined,
            });
            expect(screen.getByTestId('plan')).toHaveTextContent('Result');
        },
    );

    it('does not mount or invoke a persisted query plan while the whole cell is collapsed', async () => {
        const props = makeProps();
        const cell = {...props.cell, isCollapsed: true, isQueryPlanVisible: true};
        const {rerender} = render(<NotebookCellWrapper {...props} cell={cell} />);
        await settle();
        expect(screen.queryByTestId('explain-view')).not.toBeInTheDocument();
        expect(screen.queryByRole('textbox', {name: 'SQL editor'})).not.toBeInTheDocument();
        rerender(<NotebookCellWrapper {...props} cell={cell} activeSchema="reporting" />);
        await settle();
        expect(mockInvoke).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTitle('editor.notebook.expandCell'));
        expect(props.onUpdate).toHaveBeenCalledExactlyOnceWith({isCollapsed: false});
        expect(mockInvoke).not.toHaveBeenCalled();
        rerender(
            <NotebookCellWrapper
                {...props}
                activeSchema="reporting"
                cell={{...cell, isCollapsed: false}}
            />,
        );
        await settle();
        expect(mockInvoke).toHaveBeenCalledExactlyOnceWith('explain_query_plan', {
            connectionId: 'cell-connection',
            query: props.cell.content,
            schema: 'reporting',
            analyze: false,
            database: undefined,
        });
    });

    it('forwards schema changes without automatically executing a new plan', async () => {
        const props = makeProps();
        const cell = {...props.cell, isQueryPlanVisible: true};
        const onSchemaChange = vi.fn();
        const {rerender} = render(
            <NotebookCellWrapper
                {...props}
                cell={cell}
                selectedDatabases={['analytics', 'reporting']}
                onSchemaChange={onSchemaChange}
            />,
        );
        await settle();
        fireEvent.click(screen.getByTitle('editor.activeDatabase'));
        fireEvent.click(screen.getByRole('button', {name: 'reporting'}));
        expect(onSchemaChange).toHaveBeenCalledExactlyOnceWith('reporting');
        rerender(
            <NotebookCellWrapper
                {...props}
                cell={cell}
                activeSchema="reporting"
                selectedDatabases={['analytics', 'reporting']}
                onSchemaChange={onSchemaChange}
            />,
        );
        await settle();
        expect(screen.queryByTestId('plan')).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('editor.notebook.queryPlanOutdated');
        expect(mockInvoke).toHaveBeenCalledTimes(1);
        await act(async () => {
            fireEvent.click(screen.getByTitle('editor.visualExplain.rerun'));
        });
        expect(mockInvoke).toHaveBeenCalledTimes(2);
        expect(mockInvoke).toHaveBeenLastCalledWith('explain_query_plan', {
            connectionId: 'cell-connection',
            query: props.cell.content,
            schema: 'reporting',
            analyze: false,
            database: undefined,
        });
    });

    it('blocks unresolved cell references until the first valid resolved query is supplied', async () => {
        const props = makeProps();
        const cell = {...props.cell, content: 'SELECT * FROM {{cell_1}}', isQueryPlanVisible: true};
        const {rerender} = render(
            <NotebookCellWrapper
                {...props}
                cell={cell}
                explainQuery={{
                    sql: cell.content,
                    unresolvedRefs: [{match: '{{cell_1}}', cellIndex: 0}],
                }}
            />,
        );
        await settle();
        expect(screen.getByRole('alert')).toHaveTextContent(
            'editor.notebook.queryPlanUnresolved: {{cell_1}}',
        );
        expect(screen.getByTitle('editor.visualExplain.rerun')).toBeDisabled();
        expect(mockInvoke).not.toHaveBeenCalled();
        rerender(
            <NotebookCellWrapper
                {...props}
                cell={cell}
                explainQuery={{sql: 'SELECT 42', unresolvedRefs: []}}
            />,
        );
        await settle();
        expect(mockInvoke).toHaveBeenCalledExactlyOnceWith('explain_query_plan', {
            connectionId: 'cell-connection',
            query: 'SELECT 42',
            schema: 'analytics',
            analyze: false,
            database: undefined,
        });
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
});

describe('NotebookCellWrapper run affected action', () => {
    const label = 'editor.notebook.execution.runAffected';

    it('activates through the keyboard and has an accessible name and focus style', async () => {
        const action = vi.fn();
        const user = userEvent.setup();
        render(<NotebookCellWrapper {...makeProps()} onRunAffected={action} />);
        const button = screen.getByRole('button', {name: label});
        expect(button).toHaveClass('focus-visible:outline-focus');
        expect(button).toHaveAttribute('title', label);
        button.focus();
        expect(button).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(action).toHaveBeenCalledOnce();
    });

    it.each([
        {isDisabled: true, isRunBusy: false, reason: 'editor.notebook.runDisabledReason'},
        {isDisabled: false, isRunBusy: true, reason: 'editor.notebook.execution.busy'},
    ])('disables the action with $reason', ({isDisabled, isRunBusy, reason}) => {
        const props = makeProps();
        const action = vi.fn();
        render(
            <NotebookCellWrapper
                {...props}
                cell={{...props.cell, isDisabled}}
                isRunBusy={isRunBusy}
                onRunAffected={action}
            />,
        );
        const button = screen.getByRole('button', {name: label});
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute('title', reason);
        fireEvent.click(button);
        expect(action).not.toHaveBeenCalled();
    });

    it.each([
        {type: 'markdown', content: '# Notes'},
        {type: 'sql', content: '   '},
    ] as const)('does not offer the action for $type content "$content"', ({type, content}) => {
        const props = makeProps();
        render(
            <NotebookCellWrapper
                {...props}
                cell={{...props.cell, type, content}}
                onRunAffected={vi.fn()}
            />,
        );
        expect(screen.queryByRole('button', {name: label})).not.toBeInTheDocument();
    });
});

describe('NotebookCellWrapper run above and run below actions', () => {
    const above = 'editor.notebook.execution.runAbove';
    const below = 'editor.notebook.execution.runBelow';

    it('runs each side through the keyboard, with a visible focus style', async () => {
        const onRunAbove = vi.fn();
        const onRunBelow = vi.fn();
        const user = userEvent.setup();
        render(
            <NotebookCellWrapper
                {...makeProps()}
                onRunAbove={onRunAbove}
                canRunAbove
                onRunBelow={onRunBelow}
                canRunBelow
            />,
        );
        for (const [label, action] of [
            [above, onRunAbove],
            [below, onRunBelow],
        ] as const) {
            const button = screen.getByRole('button', {name: label});
            expect(button).toHaveClass('focus-visible:outline-focus');
            expect(button).toHaveAttribute('title', label);
            button.focus();
            await user.keyboard('{Enter}');
            expect(action).toHaveBeenCalledOnce();
        }
    });

    it('disables a side with nothing to run and says why', () => {
        const onRunBelow = vi.fn();
        render(
            <NotebookCellWrapper
                {...makeProps()}
                onRunAbove={vi.fn()}
                canRunAbove={false}
                onRunBelow={onRunBelow}
                canRunBelow={false}
            />,
        );
        const up = screen.getByRole('button', {name: above});
        expect(up).toBeDisabled();
        expect(up).toHaveAttribute('title', 'editor.notebook.execution.noneAbove');
        const button = screen.getByRole('button', {name: below});
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute('title', 'editor.notebook.execution.noneBelow');
        fireEvent.click(button);
        expect(onRunBelow).not.toHaveBeenCalled();
    });

    it('offers both sides on a Markdown or disabled cell, and blocks them while a run is busy', () => {
        const props = makeProps();
        const {rerender} = render(
            <NotebookCellWrapper
                {...props}
                cell={{id: 'cell-2', type: 'markdown', content: '# Notes'}}
                onRunAbove={vi.fn()}
                canRunAbove
                onRunBelow={vi.fn()}
                canRunBelow
            />,
        );
        expect(screen.getByRole('button', {name: above})).toBeEnabled();
        expect(screen.getByRole('button', {name: below})).toBeEnabled();
        rerender(
            <NotebookCellWrapper
                {...props}
                cell={{...props.cell, isDisabled: true}}
                onRunAbove={vi.fn()}
                canRunAbove
                onRunBelow={vi.fn()}
                canRunBelow
                isRunBusy
            />,
        );
        for (const label of [above, below]) {
            const button = screen.getByRole('button', {name: label});
            expect(button).toBeDisabled();
            expect(button).toHaveAttribute('title', 'editor.notebook.execution.busy');
        }
    });
});

describe('NotebookCellWrapper duplicate action', () => {
    const label = 'editor.notebook.duplicateCellToEnd';

    beforeEach(() => {
        mockInvoke.mockReset().mockResolvedValue({
            kind: 'plan',
            plan: parsePostgresJson('[{"Plan":{"Node Type":"Result"}}]'),
        });
        database.getConnectionData.mockReset().mockReturnValue({
            capabilities: {explain: true},
            driver: 'postgres',
        });
    });

    it.each(['sql', 'markdown'] as const)(
        'offers a labelled duplicate button on %s cells',
        (type) => {
            const onDuplicate = vi.fn();
            const props = makeProps();
            render(
                <NotebookCellWrapper
                    {...props}
                    cell={{...props.cell, type}}
                    onDuplicate={onDuplicate}
                    canDuplicate
                />,
            );
            const button = screen.getByRole('button', {name: label});
            expect(button).toHaveAttribute('title', label);
            expect(button).toBeEnabled();
            fireEvent.click(button);
            expect(onDuplicate).toHaveBeenCalledTimes(1);
            expect(props.onRun).not.toHaveBeenCalled();
        },
    );

    it('is disabled when duplication is not allowed', () => {
        const onDuplicate = vi.fn();
        render(
            <NotebookCellWrapper {...makeProps()} onDuplicate={onDuplicate} canDuplicate={false} />,
        );
        const button = screen.getByRole('button', {name: label});
        expect(button).toBeDisabled();
        fireEvent.click(button);
        expect(onDuplicate).not.toHaveBeenCalled();
    });

    it('does not fetch a query plan for the copy of a cell whose plan is open', async () => {
        const props = makeProps();
        const source = {...props.cell, isQueryPlanVisible: true, result: null};
        const explainQuery = {sql: source.content, unresolvedRefs: []};

        // Control: the open plan of the original is fetched on mount.
        const {unmount} = render(
            <NotebookCellWrapper {...props} cell={source} explainQuery={explainQuery} />,
        );
        await settle();
        expect(mockInvoke).toHaveBeenCalledTimes(1);
        unmount();
        mockInvoke.mockClear();

        const copy = duplicateCell(source);
        render(<NotebookCellWrapper {...props} cell={copy} explainQuery={explainQuery} />);
        await settle();
        expect(mockInvoke).not.toHaveBeenCalled();
        expect(screen.queryByTestId('explain-view')).not.toBeInTheDocument();
        expect(copy.isQueryPlanVisible).toBe(false);
    });

    it('is hidden without a duplicate handler', () => {
        render(<NotebookCellWrapper {...makeProps()} />);
        expect(screen.queryByRole('button', {name: label})).not.toBeInTheDocument();
    });
});

describe('NotebookCellWrapper report inclusion toggle', () => {
    it('defaults to included and toggles includeInReport via onUpdate', () => {
        const props = makeProps();
        const {rerender} = render(<NotebookCellWrapper {...props} />);

        const toggle = screen.getByRole('button', {name: 'editor.notebook.includeInReport'});
        expect(toggle).toHaveAttribute('aria-pressed', 'true');

        fireEvent.click(toggle);
        expect(props.onUpdate).toHaveBeenCalledWith({includeInReport: false});

        rerender(<NotebookCellWrapper {...props} cell={{...props.cell, includeInReport: false}} />);
        const excludedToggle = screen.getByRole('button', {
            name: 'editor.notebook.includeInReport',
        });
        expect(excludedToggle).toHaveAttribute('aria-pressed', 'false');

        fireEvent.click(excludedToggle);
        expect(props.onUpdate).toHaveBeenCalledWith({includeInReport: true});
    });
});

describe('NotebookCellWrapper enable/disable toggle', () => {
    const disableLabel = 'editor.notebook.disableCell';
    const enableLabel = 'editor.notebook.enableCell';

    beforeEach(() => {
        mockInvoke.mockReset();
        database.getConnectionData.mockReset().mockReturnValue({
            capabilities: {explain: true},
            driver: 'postgres',
        });
    });

    it('defaults a legacy SQL cell to enabled and disables it through onUpdate', () => {
        const props = makeProps();
        render(<NotebookCellWrapper {...props} />);
        const toggle = screen.getByRole('button', {name: disableLabel});
        expect(toggle).toHaveAttribute('aria-pressed', 'false');
        expect(screen.getByRole('button', {name: 'editor.notebook.runCell'})).toBeEnabled();
        expect(screen.queryByText('editor.notebook.cellDisabled')).not.toBeInTheDocument();
        fireEvent.click(toggle);
        expect(props.onUpdate).toHaveBeenCalledExactlyOnceWith({isDisabled: true});
        expect(props.onRun).not.toHaveBeenCalled();
    });

    it('shows the disabled state, explains why run is off and re-enables without running', async () => {
        const props = makeProps();
        render(
            <NotebookCellWrapper
                {...props}
                cell={{...props.cell, isDisabled: true, isQueryPlanVisible: true}}
            />,
        );
        await settle();
        const toggle = screen.getByRole('button', {name: enableLabel});
        expect(toggle).toHaveAttribute('aria-pressed', 'true');
        const run = screen.getByRole('button', {name: 'editor.notebook.runDisabledReason'});
        expect(run).toBeDisabled();
        expect(run).toHaveAttribute('title', 'editor.notebook.runDisabledReason');
        expect(screen.getByText('editor.notebook.cellDisabled')).toBeInTheDocument();
        // The plan toggle stays in place but is off, and no EXPLAIN is sent while disabled,
        // even with the plan left open.
        expect(screen.getByRole('button', {name: 'editor.notebook.hideQueryPlan'})).toBeDisabled();
        expect(screen.queryByTestId('explain-view')).not.toBeInTheDocument();
        expect(mockInvoke).not.toHaveBeenCalled();

        fireEvent.click(toggle);
        expect(props.onUpdate).toHaveBeenCalledExactlyOnceWith({isDisabled: undefined});
        expect(props.onRun).not.toHaveBeenCalled();
    });

    it('offers no toggle on Markdown cells', () => {
        render(
            <NotebookCellWrapper
                {...makeProps()}
                cell={{id: 'md', type: 'markdown', content: '# Notes', isDisabled: true}}
            />,
        );
        expect(screen.queryByRole('button', {name: disableLabel})).not.toBeInTheDocument();
        expect(screen.queryByRole('button', {name: enableLabel})).not.toBeInTheDocument();
        expect(screen.queryByText('editor.notebook.cellDisabled')).not.toBeInTheDocument();
    });
});

describe('NotebookCellWrapper result alias', () => {
    beforeEach(() => {
        database.getConnectionData.mockReset().mockReturnValue(undefined);
    });

    it('saves an accepted alias and leaves a refused one unsaved', () => {
        const props = makeProps();
        const checkAlias = vi.fn((alias: string) =>
            alias === 'sales'
                ? ({ok: true, alias: 'sales'} as const)
                : ({ok: false, issue: 'reserved'} as const),
        );
        render(<NotebookCellWrapper {...props} checkAlias={checkAlias} />);
        fireEvent.click(screen.getByRole('button', {name: 'editor.notebook.alias.add'}));
        const input = screen.getByRole('textbox', {name: 'editor.notebook.alias.label'});
        fireEvent.change(input, {target: {value: 'cell_1'}});
        fireEvent.keyDown(input, {key: 'Enter'});
        expect(props.onUpdate).not.toHaveBeenCalled();
        expect(screen.getByRole('alert')).toHaveTextContent(
            'editor.notebook.alias.issues.reserved',
        );
        fireEvent.change(input, {target: {value: 'sales'}});
        fireEvent.keyDown(input, {key: 'Enter'});
        expect(checkAlias).toHaveBeenLastCalledWith('sales');
        expect(props.onUpdate).toHaveBeenCalledExactlyOnceWith({alias: 'sales'});
    });

    it('shows no alias control on Markdown cells', () => {
        const props = makeProps();
        render(
            <NotebookCellWrapper
                {...props}
                cell={{id: 'md', type: 'markdown', content: '# Notes'}}
                checkAlias={vi.fn()}
            />,
        );
        expect(screen.queryByRole('button', {name: 'editor.notebook.alias.add'})).toBeNull();
    });
});

describe('NotebookCellWrapper row count check', () => {
    it('stores a changed expectation on the cell without running anything', async () => {
        mockInvoke.mockReset();
        const props = makeProps();
        render(<NotebookCellWrapper {...props} />);
        await settle();
        fireEvent.click(screen.getByRole('button', {name: 'Expect no rows'}));
        expect(props.onUpdate).toHaveBeenCalledWith({rowCountCheck: {kind: 'zero'}});
        expect(props.onRun).not.toHaveBeenCalled();
        expect(mockInvoke).not.toHaveBeenCalled();
    });

    it('judges the result on the SQL with its parameters filled in', async () => {
        const props = makeProps();
        const {rerender} = render(<NotebookCellWrapper {...props} />);
        await settle();
        const result = () => screen.getByRole('button', {name: 'Expect no rows'});
        expect(result()).toHaveAttribute('data-sql', 'SELECT * FROM widgets');
        rerender(<NotebookCellWrapper {...props} checkedSql="SELECT * FROM gadgets" />);
        expect(result()).toHaveAttribute('data-sql', 'SELECT * FROM gadgets');
    });
});

describe('NotebookCellWrapper connection picker', () => {
    const label = 'editor.notebook.connection.label';
    const options = [{id: 'warehouse', name: 'Warehouse'}];

    beforeEach(() => {
        database.getConnectionData.mockReset().mockReturnValue(undefined);
    });

    it('stays hidden while no other connection is open', () => {
        render(
            <NotebookCellWrapper
                {...makeProps()}
                connectionOptions={[]}
                onConnectionChange={vi.fn()}
            />,
        );
        expect(screen.queryByRole('button', {name: label})).not.toBeInTheDocument();
    });

    it('defaults to the notebook connection and picks another one from the listbox', () => {
        const onConnectionChange = vi.fn();
        render(
            <NotebookCellWrapper
                {...makeProps()}
                connectionOptions={options}
                onConnectionChange={onConnectionChange}
            />,
        );
        const trigger = screen.getByRole('button', {name: label});
        expect(trigger).toHaveTextContent('editor.notebook.connection.notebook');
        expect(trigger).not.toHaveAttribute('aria-invalid');
        openSelect(trigger);
        expect(optionLabels()).toEqual(['editor.notebook.connection.notebook', 'Warehouse']);
        fireEvent.click(screen.getByRole('option', {name: 'Warehouse'}));
        expect(onConnectionChange).toHaveBeenCalledExactlyOnceWith('warehouse');
    });

    it('goes back to the notebook connection', () => {
        const onConnectionChange = vi.fn();
        const props = makeProps();
        render(
            <NotebookCellWrapper
                {...props}
                cell={{...props.cell, connectionId: 'warehouse'}}
                connectionOptions={options}
                onConnectionChange={onConnectionChange}
            />,
        );
        const trigger = screen.getByRole('button', {name: label});
        expect(trigger).toHaveTextContent('Warehouse');
        chooseOption(trigger, 'editor.notebook.connection.notebook');
        expect(onConnectionChange).toHaveBeenCalledExactlyOnceWith('');
    });

    it('shows an override equal to the notebook connection as the notebook connection', () => {
        const props = makeProps();
        render(
            <NotebookCellWrapper
                {...props}
                cell={{...props.cell, connectionId: 'home'}}
                notebookConnectionId="home"
                connectionOptions={options}
                onConnectionChange={vi.fn()}
            />,
        );
        const trigger = screen.getByRole('button', {name: label});
        expect(trigger).toHaveTextContent('editor.notebook.connection.notebook');
        expect(trigger).not.toHaveAttribute('aria-invalid');
    });

    it('shows a deleted connection as an invalid choice instead of another connection', () => {
        const props = makeProps();
        render(
            <NotebookCellWrapper
                {...props}
                cell={{...props.cell, connectionId: 'gone'}}
                connectionOptions={[]}
                connectionProblem="missing"
                onConnectionChange={vi.fn()}
            />,
        );
        const trigger = screen.getByRole('button', {name: label});
        expect(trigger).toHaveTextContent('editor.notebook.connection.missing');
        expect(trigger).toHaveAttribute('aria-invalid', 'true');
    });

    it('offers no picker on Markdown cells', () => {
        render(
            <NotebookCellWrapper
                {...makeProps()}
                cell={{id: 'md', type: 'markdown', content: '# Notes'}}
                connectionOptions={options}
                onConnectionChange={vi.fn()}
            />,
        );
        expect(screen.queryByRole('button', {name: label})).not.toBeInTheDocument();
    });
});
