import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {DmlPreview} from '@/api/contract';
import {AiApprovalModal} from '@/components/modals/AiApprovalModal';
import {TabularisClientContext} from '@/contexts/TabularisClientContext';
import type {PendingApproval} from '@/types/ai';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: Record<string, unknown>) =>
            options ? `${key} ${JSON.stringify(options)}` : key,
        i18n: {language: 'en'},
    }),
}));

// The shared setup replaces the icons with a short list that lacks this dialog's.
vi.mock('lucide-react', async (importOriginal) => importOriginal());
vi.mock('@/hooks/useEditorTheme', () => ({useEditorTheme: () => ({id: 'test'})}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {displayTimezone: 'UTC'}}),
}));
vi.mock('@/themes/themeUtils', () => ({loadMonacoTheme: vi.fn()}));
vi.mock('@/themes/themeRuntime', () => ({getMonacoThemeId: () => 'test'}));
vi.mock('@/components/explain/VisualExplainView', () => ({VisualExplainView: () => null}));
vi.mock('@/components/ui/LazyMonaco', () => ({
    MonacoEditor: ({
        value,
        onChange,
        options,
    }: {
        value: string;
        onChange: (value: string) => void;
        options: {readOnly: boolean};
    }) => (
        <textarea
            data-testid="query"
            value={value}
            readOnly={options.readOnly}
            onChange={(event) => onChange(event.target.value)}
        />
    ),
}));

const QUERY = "UPDATE customers SET country = 'DE' WHERE country = 'FR'";
const EDITED = "UPDATE customers SET country = 'DE' WHERE country = 'ES'";

const approval: PendingApproval = {
    id: 'approval-1',
    createdAt: '2026-12-17T10:00:00Z',
    sessionId: 'mcp-session',
    connectionId: 'connection-1',
    connectionName: 'Fixture',
    query: QUERY,
    queryKind: 'write',
    clientHint: null,
    explainPlan: null,
    explainError: 'no plan',
};

function preview(overrides: Partial<DmlPreview> = {}): DmlPreview {
    return {
        kind: 'update',
        target: '"customers"',
        sourceSql: QUERY,
        connectionId: 'connection-1',
        schema: null,
        database: null,
        previewSql: 'SELECT 1',
        assignedColumns: ['country'],
        hasFilter: true,
        limit: 10,
        matchedRows: 13,
        truncated: true,
        computedAt: '2026-12-17T10:00:05Z',
        triggers: 0,
        rules: 0,
        rowSecurity: false,
        result: {
            columns: ['country (current)', 'country (proposed)', 'id'],
            rows: [['FR', 'DE', 1]],
            affected_rows: 0,
        },
        ...overrides,
    } as DmlPreview;
}

const call = vi.fn();

function modal(current: PendingApproval, handlers: Record<string, unknown> = {}) {
    return (
        <TabularisClientContext.Provider value={{call} as never}>
            <AiApprovalModal
                approval={current}
                onApprove={vi.fn()}
                onDeny={vi.fn()}
                onClose={vi.fn()}
                {...handlers}
            />
        </TabularisClientContext.Provider>
    );
}

const matched = (rows: string) => `editor.dmlPreview.matched ${JSON.stringify({rows})}`;
const reason = (text: string) => `aiApproval.previewUnavailable ${JSON.stringify({reason: text})}`;
const refresh = () => screen.getByRole('button', {name: 'aiApproval.previewRefresh'});
const edit = (text: string) =>
    fireEvent.change(screen.getByTestId('query'), {target: {value: text}});

describe('AiApprovalModal row preview', () => {
    beforeEach(() => {
        call.mockReset();
        call.mockResolvedValue(preview());
    });

    it('asks for the preview by approval ID when the dialog opens', async () => {
        render(modal(approval));

        await screen.findByText(matched('13'));
        expect(call).toHaveBeenCalledTimes(1);
        expect(call).toHaveBeenCalledWith('preview_pending_approval', {approvalId: 'approval-1'});
    });

    it('shows the count, the sample size, both values and the time of an UPDATE', async () => {
        render(modal(approval));

        await screen.findByText(matched('13'));
        expect(
            screen.getByText('editor.dmlPreview.showing {"shown":"10","matched":"13"}'),
        ).toBeInTheDocument();
        expect(
            screen.getByText('aiApproval.previewComputedAt {"time":"10:00:05"}'),
        ).toBeInTheDocument();
        expect(screen.getByText('editor.dmlPreview.notConverted')).toBeInTheDocument();
        const table = screen.getByRole('table');
        expect(within(table).getByText('country (current)')).toBeInTheDocument();
        expect(within(table).getByText('country (proposed)')).toBeInTheDocument();
        expect(within(table).getByText('FR')).toBeInTheDocument();
        expect(within(table).getByText('DE')).toBeInTheDocument();
    });

    it('shows every matching row of a small DELETE without a sample note', async () => {
        call.mockResolvedValue(
            preview({
                kind: 'delete',
                assignedColumns: [],
                matchedRows: 1,
                truncated: false,
                result: {columns: ['id'], rows: [[7]], affected_rows: 0} as never,
            }),
        );
        render(modal(approval));

        await screen.findByText(matched('1'));
        expect(screen.getByRole('table')).toHaveTextContent('7');
        expect(screen.queryByText(/editor\.dmlPreview\.showing/)).not.toBeInTheDocument();
        expect(screen.queryByText('editor.dmlPreview.notConverted')).not.toBeInTheDocument();
    });

    it('says so when no row matches', async () => {
        call.mockResolvedValue(
            preview({
                matchedRows: 0,
                truncated: false,
                result: {columns: ['id'], rows: [], affected_rows: 0} as never,
            }),
        );
        render(modal(approval));

        await screen.findByText(matched('0'));
        expect(screen.getByText('editor.dmlPreview.empty')).toBeInTheDocument();
        expect(screen.queryByRole('table')).not.toBeInTheDocument();
    });

    it('warns when the statement can affect other rows than the count', async () => {
        call.mockResolvedValue(preview({rowSecurity: true, triggers: 2, hasFilter: false}));
        render(modal(approval));

        await screen.findByText(matched('13'));
        expect(screen.getByText(/editor\.dmlPreview\.rowSecurity/)).toBeInTheDocument();
        expect(screen.getByText(/editor\.dmlPreview\.triggers/)).toBeInTheDocument();
        expect(screen.getByText(/editor\.dmlPreview\.noFilter/)).toBeInTheDocument();
    });

    it('marks the preview stale on an edit and renews it only on Refresh', async () => {
        render(modal(approval));
        await screen.findByText(matched('13'));
        expect(screen.queryByText('aiApproval.previewStale')).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('aiApproval.editQuery'));
        edit(EDITED);
        expect(screen.getByText('aiApproval.previewStale')).toBeInTheDocument();
        expect(screen.getByText(matched('13'))).toBeInTheDocument();
        expect(call).toHaveBeenCalledTimes(1);

        edit(QUERY);
        expect(screen.queryByText('aiApproval.previewStale')).not.toBeInTheDocument();

        edit(EDITED);
        call.mockResolvedValue(preview({sourceSql: EDITED, matchedRows: 5, truncated: false}));
        fireEvent.click(refresh());
        await screen.findByText(matched('5'));
        expect(call).toHaveBeenLastCalledWith('preview_pending_approval', {
            approvalId: 'approval-1',
            editedQuery: EDITED,
        });
        expect(screen.queryByText('aiApproval.previewStale')).not.toBeInTheDocument();
    });

    it('marks an edit that is locked again as the original query', async () => {
        render(modal(approval));
        await screen.findByText(matched('13'));

        fireEvent.click(screen.getByText('aiApproval.editQuery'));
        edit(EDITED);
        fireEvent.click(screen.getByText('aiApproval.lockQuery'));
        expect(screen.queryByText('aiApproval.previewStale')).not.toBeInTheDocument();
    });

    it('says the plan is for the original query after an edit', async () => {
        render(modal(approval));
        await screen.findByText(matched('13'));
        expect(screen.queryByText('aiApproval.planForOriginal')).not.toBeInTheDocument();

        fireEvent.click(screen.getByText('aiApproval.editQuery'));
        edit(EDITED);
        expect(screen.getByText('aiApproval.planForOriginal')).toBeInTheDocument();
        fireEvent.click(refresh());
        await waitFor(() => expect(call).toHaveBeenCalledTimes(2));
        expect(screen.getByText('aiApproval.planForOriginal')).toBeInTheDocument();

        edit(QUERY);
        expect(screen.queryByText('aiApproval.planForOriginal')).not.toBeInTheDocument();
    });

    it('shows why there is no preview and still approves and denies', async () => {
        call.mockRejectedValue(new Error('Preview does not support subqueries.'));
        const onApprove = vi.fn();
        const onDeny = vi.fn();
        render(modal(approval, {onApprove, onDeny}));

        await screen.findByText(reason('Preview does not support subqueries.'));
        await act(async () => {
            fireEvent.click(screen.getByText('aiApproval.approve'));
        });
        expect(onApprove).toHaveBeenCalledWith(undefined);
        await act(async () => {
            fireEvent.click(screen.getByText('aiApproval.deny'));
        });
        expect(onDeny).toHaveBeenCalledWith(undefined);
    });

    it('approves while the preview is still running', async () => {
        call.mockReturnValue(new Promise(() => {}));
        const onApprove = vi.fn();
        render(modal(approval, {onApprove}));

        expect(screen.getByText('aiApproval.previewLoading')).toBeInTheDocument();
        await act(async () => {
            fireEvent.click(screen.getByText('aiApproval.approve'));
        });
        expect(onApprove).toHaveBeenCalledTimes(1);
    });

    it('hides the old count while it counts again', async () => {
        render(modal(approval));
        await screen.findByText(matched('13'));

        call.mockReturnValue(new Promise(() => {}));
        fireEvent.click(refresh());
        expect(screen.getByText('aiApproval.previewLoading')).toBeInTheDocument();
        expect(screen.queryByText(matched('13'))).not.toBeInTheDocument();
        expect(refresh()).toBeDisabled();
    });

    it('replaces the old count with the reason when a refresh fails', async () => {
        render(modal(approval));
        await screen.findByText(matched('13'));

        call.mockRejectedValue(new Error('The preview timed out after 15 seconds.'));
        fireEvent.click(refresh());
        await screen.findByText(reason('The preview timed out after 15 seconds.'));
        expect(screen.queryByText(matched('13'))).not.toBeInTheDocument();
    });

    it('starts the next approval without the count of the previous one', async () => {
        const {rerender} = render(modal(approval));
        await screen.findByText(matched('13'));

        call.mockReturnValue(new Promise(() => {}));
        rerender(modal({...approval, id: 'approval-2', query: EDITED}));
        expect(screen.getByText('aiApproval.previewLoading')).toBeInTheDocument();
        expect(screen.queryByText(matched('13'))).not.toBeInTheDocument();
        expect(refresh()).toBeDisabled();
    });

    it('drops an answer that arrives after the next approval is shown', async () => {
        let answerFirst: (value: DmlPreview) => void = () => {};
        call.mockReturnValueOnce(
            new Promise<DmlPreview>((resolve) => {
                answerFirst = resolve;
            }),
        );
        const {rerender} = render(modal(approval));

        const next = {...approval, id: 'approval-2', query: EDITED};
        call.mockResolvedValue(preview({sourceSql: EDITED, matchedRows: 5, truncated: false}));
        rerender(modal(next));
        await screen.findByText(matched('5'));

        await act(async () => answerFirst(preview()));
        expect(screen.getByText(matched('5'))).toBeInTheDocument();
        expect(screen.queryByText(matched('13'))).not.toBeInTheDocument();
    });
});
