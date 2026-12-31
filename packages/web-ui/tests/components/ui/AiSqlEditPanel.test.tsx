import {act, fireEvent, render, screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {QueryResult} from '@/types/editor';
import type {editor} from 'monaco-editor';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {AiSqlEditPanel} from '@/components/ui/AiSqlEditPanel';
import en from '@/i18n/locales/en.json';
import {captureSqlSelection} from '@/utils/aiSqlEdit';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';

const call = vi.hoisted(() => vi.fn());
vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string, options?: {number: number}) =>
            key === 'ai.reuseInstructionLabel'
                ? en.ai.reuseInstructionLabel.replace('{{number}}', String(options?.number))
                : key,
    }),
}));
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call})}));
vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({openExternalUrl: vi.fn()}),
}));
vi.mock('@/hooks/useSettings', () => ({
    useSettings: () => ({settings: {aiProvider: 'ollama', aiModel: 'test-model'}}),
}));
vi.mock('@/hooks/useAiChatModels', () => ({
    useAiChatModels: () => ({
        selected: {provider: 'ollama', model: 'test-model', label: 'Ollama · test-model'},
        value: 'test-model',
        options: ['test-model'],
        labels: {},
        icons: new Map(),
        choices: new Map(),
        setOverride: vi.fn(),
    }),
}));
vi.mock('@/utils/sqlHighlight', () => ({useColorizedSql: () => null}));
vi.unmock('lucide-react');

const editReply = (sql: string, markdown = '') => JSON.stringify({action: 'edit', sql, markdown});

function setup(result?: QueryResult) {
    const onShowChart = vi.fn();
    const onClose = vi.fn();
    const sql = 'SELECT amount FROM orders';
    const model = {
        getValue: () => sql,
        getValueInRange: vi.fn(() => sql),
        getOffsetAt: ({column}: {column: number}) => column - 1,
        isDisposed: () => false,
    };
    const range = {startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 26};
    const target = {set: vi.fn(), clear: vi.fn(), getRange: () => range};
    let changed = () => {};
    const code = {
        getModel: () => model,
        getSelections: () => [range],
        createDecorationsCollection: () => target,
        getRawOptions: () => ({}),
        onDidChangeModelContent: (listener: () => void) => {
            changed = listener;
            return {dispose: vi.fn()};
        },
        onDidChangeModel: () => ({dispose: vi.fn()}),
        pushUndoStop: vi.fn(),
        executeEdits: vi.fn(() => true),
        revealRangeInCenterIfOutsideViewport: vi.fn(),
        focus: vi.fn(),
    };
    const selection = captureSqlSelection(
        code as unknown as editor.IStandaloneCodeEditor,
        'scope',
    )!;
    const panel = (result?: QueryResult) => (
        <AiSqlEditPanel
            docked
            result={result}
            onShowChart={onShowChart}
            selection={selection}
            connectionId="plugin-connection"
            database="sales"
            schema="store"
            syntax={resolveSqlSyntax({sql_dialect: 'mssql'})}
            onClose={onClose}
        />
    );
    const view = render(panel(result));
    const input = screen.getByRole<HTMLTextAreaElement>('textbox');
    const send = () => fireEvent.keyDown(input, {key: 'Enter'});
    return {
        code,
        model,
        target,
        input,
        send,
        onClose,
        onShowChart,
        updateResult: (result?: QueryResult) => view.rerender(panel(result)),
        change: () => changed(),
        ...view,
    };
}

describe('AiSqlEditPanel', () => {
    beforeEach(() => call.mockReset());

    it('updates the preview when a terminator is added and removed outside the selection', async () => {
        call.mockResolvedValueOnce('schema').mockResolvedValueOnce(editReply('SELECT 2;'));
        const {input, send, model, change} = setup();
        const original = model.getValue();
        const source = vi.spyOn(model, 'getValue');
        fireEvent.change(input, {target: {value: 'Select two'}});
        await act(async () => send());
        expect(screen.getByText('SELECT 2;')).toBeVisible();
        source.mockReturnValue(original + ';');
        act(change);
        expect(screen.getByText('SELECT 2')).toBeVisible();
        source.mockReturnValue(original);
        act(change);
        expect(screen.getByText('SELECT 2;')).toBeVisible();
    });

    it('waits for explicit submission and lets the user retry a failed schema lookup', async () => {
        call.mockRejectedValueOnce(new Error('Schema unavailable'))
            .mockResolvedValueOnce('Table orders')
            .mockResolvedValueOnce(editReply('SELECT TOP 10 amount FROM orders'));
        const {input, send, code} = setup();
        expect(input).toHaveFocus();
        fireEvent.change(input, {target: {value: 'First ten rows'}});
        fireEvent.keyDown(input, {key: 'Enter', shiftKey: true});
        fireEvent.keyDown(input, {key: 'Enter', isComposing: true});
        expect(call).not.toHaveBeenCalled();
        send();
        expect(await screen.findByRole('alert')).toHaveTextContent('Schema unavailable');
        expect(input).toHaveValue('First ten rows');
        expect(call).toHaveBeenCalledExactlyOnceWith('get_ai_schema_context', {
            connectionId: 'plugin-connection',
            database: 'sales',
            schema: 'store',
            references: expect.arrayContaining([{name: 'orders'}, {name: 'rows'}]),
        });
        send();
        expect(await screen.findByRole('button', {name: 'ai.replaceSelection'})).toBeEnabled();
        expect(call).toHaveBeenLastCalledWith('generate_ai_query', {
            requestId: expect.any(String),
            req: {
                model: 'test-model',
                purpose: 'assistant',
                provider: 'ollama',
                schema: 'Table orders',
                prompt: expect.stringContaining('mssql'),
            },
        });
        expect(code.executeEdits).not.toHaveBeenCalled();
    });

    it('ignores a pending schema response after the owning console unmounts', async () => {
        let finish!: (schema: string) => void;
        call.mockReturnValueOnce(
            new Promise<string>((resolve) => {
                finish = resolve;
            }),
        );
        const {send, unmount} = setup();
        fireEvent.click(screen.getByRole('button', {name: 'ai.optimize'}));
        expect(call).not.toHaveBeenCalled();
        send();
        send();
        expect(call).toHaveBeenCalledTimes(1);
        unmount();
        await act(async () => finish('Table orders'));
        expect(call).toHaveBeenCalledTimes(1);
    });

    it('stops during schema lookup without sending SQL and keeps the prompt for retry', async () => {
        let finish!: (schema: string) => void;
        call.mockReturnValueOnce(
            new Promise<string>((resolve) => {
                finish = resolve;
            }),
        );
        const {input, send} = setup();
        fireEvent.change(input, {target: {value: 'Keep my instruction'}});
        send();
        fireEvent.click(screen.getByRole('button', {name: 'ai.stopGeneration'}));
        expect(input).toHaveFocus();
        expect(input).toHaveValue('Keep my instruction');
        await act(async () => finish('Table orders'));
        expect(call).toHaveBeenCalledTimes(1);
    });

    it('cancels the matching request and ignores its late response during the next request', async () => {
        let finish!: (sql: string) => void;
        let retry!: (sql: string) => void;
        call.mockResolvedValueOnce('Table orders')
            .mockReturnValueOnce(
                new Promise<string>((resolve) => {
                    finish = resolve;
                }),
            )
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce('Table orders')
            .mockReturnValueOnce(
                new Promise<string>((resolve) => {
                    retry = resolve;
                }),
            );
        const {input, send, code} = setup();
        fireEvent.change(input, {target: {value: 'Select two'}});
        await act(async () => send());
        const {requestId} = call.mock.calls[1][1];
        fireEvent.click(screen.getByRole('button', {name: 'ai.stopGeneration'}));
        expect(call).toHaveBeenLastCalledWith('cancel_ai_generation', {requestId});
        await act(async () => send());
        expect(call.mock.calls[4][1].requestId).not.toEqual(requestId);
        await act(async () => finish('SELECT 1'));
        expect(screen.getByRole('button', {name: 'ai.stopGeneration'})).toBeEnabled();
        expect(screen.queryByText('SELECT 1')).not.toBeInTheDocument();
        await act(async () => retry(editReply('SELECT 2')));
        expect(screen.getByText('SELECT 2')).toBeInTheDocument();
        expect(code.executeEdits).not.toHaveBeenCalled();
    });

    it('carries questions and their answers into follow-ups and preserves the reviewed edit', async () => {
        call.mockResolvedValueOnce('schema')
            .mockResolvedValueOnce(editReply('SELECT 2', 'Use **two** here.'))
            .mockResolvedValueOnce('schema')
            .mockResolvedValueOnce('Each row represents an order.')
            .mockResolvedValueOnce('schema')
            .mockResolvedValueOnce('Check the order key.');
        const {input, send, code} = setup();
        fireEvent.change(input, {target: {value: 'Select two'}});
        await act(async () => send());
        expect(screen.getByText('two').tagName).toBe('STRONG');
        fireEvent.change(input, {target: {value: 'What does each row represent?'}});
        await act(async () => send());
        expect(screen.getByText('Each row represents an order.')).toBeVisible();
        fireEvent.change(input, {target: {value: 'How can I verify that?'}});
        await act(async () => send());
        const request = call.mock.lastCall?.[1].req;
        expect(request.purpose).toBe('assistant');
        expect(JSON.parse(request.prompt)).toMatchObject({
            selectedSql: 'SELECT amount FROM orders',
            proposedSql: 'SELECT 2',
            history: expect.arrayContaining([
                {request: 'What does each row represent?', reply: 'Each row represents an order.'},
            ]),
        });
        expect(code.executeEdits).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole('button', {name: 'ai.replaceSelection'}));
        expect(code.executeEdits.mock.calls[0]).toEqual([
            'ai.editSelection',
            [expect.objectContaining({text: 'SELECT 2'})],
        ]);
    });

    it('charts the loaded result with only column metadata in the request', async () => {
        const {input, send, code, onShowChart} = setup({
            columns: ['month', 'amount'],
            rows: [['2026-03', 12345]],
            affected_rows: 0,
        });
        call.mockResolvedValueOnce('schema').mockResolvedValueOnce(
            '{"action":"chart","type":"line","labelIndex":0,"valueIndices":[1]}',
        );
        fireEvent.change(input, {target: {value: 'Plot the trend'}});
        await act(async () => send());
        expect(call).toHaveBeenCalledTimes(2);
        const request = call.mock.lastCall?.[1].req;
        expect(request.purpose).toBe('assistant');
        expect(JSON.parse(request.prompt).columns).toEqual([
            {index: 0, name: 'month', kind: 'temporal'},
            {index: 1, name: 'amount', kind: 'numeric'},
        ]);
        expect(request.prompt).not.toMatch(/12345|2026-03/);
        expect(onShowChart).toHaveBeenCalledWith({
            type: 'line',
            labelIndex: 0,
            valueIndices: [1],
            columns: ['month', 'amount'],
        });
        expect(code.executeEdits).not.toHaveBeenCalled();
        expect(screen.queryByRole('button', {name: 'ai.replaceSelection'})).not.toBeInTheDocument();
    });

    it('rejects a late chart reply after the active result changes', async () => {
        const {input, send, onShowChart, updateResult} = setup({
            columns: ['item', 'total'],
            rows: [
                ['A', 1],
                ['B', 2],
            ],
            affected_rows: 0,
        });
        let finish!: (response: string) => void;
        call.mockResolvedValueOnce('schema').mockReturnValueOnce(
            new Promise<string>((resolve) => {
                finish = resolve;
            }),
        );
        fireEvent.change(input, {target: {value: 'Plot totals'}});
        await act(async () => send());
        updateResult();
        await act(async () =>
            finish('{"action":"chart","type":"bar","labelIndex":0,"valueIndices":[1]}'),
        );
        expect(screen.getByRole('alert')).toHaveTextContent('ai.resultChanged');
        expect(onShowChart).not.toHaveBeenCalled();
        expect(screen.getByRole('button', {name: 'ai.send'})).toBeEnabled();
    });

    it('accepts a chart request without a result and keeps the request editable for retry', async () => {
        call.mockResolvedValueOnce('schema').mockResolvedValueOnce('{"action":"chart"}');
        const {input, send, onShowChart} = setup();
        fireEvent.change(input, {target: {value: 'Grafico delle vendite per mese'}});
        expect(screen.getByRole('button', {name: 'ai.send'})).toBeEnabled();
        await act(async () => send());
        expect(screen.getByRole('alert')).toHaveTextContent('ai.chartNeedsResult');
        expect(input).toHaveValue('Grafico delle vendite per mese');
        expect(input).not.toHaveAttribute('readonly');
        expect(onShowChart).not.toHaveBeenCalled();
    });

    it('reuses only an older multiline question and keeps the chosen SQL until explicit submission', async () => {
        const user = userEvent.setup();
        const question = 'What does amount mean?\n\n  Explain null values too.';
        call.mockResolvedValueOnce('schema')
            .mockResolvedValueOnce('The order total.')
            .mockResolvedValueOnce('schema')
            .mockResolvedValueOnce(
                editReply('```sql\nSELECT 1\n```\n```sql\nSELECT 2\n```', 'Two options.'),
            )
            .mockResolvedValueOnce('schema')
            .mockResolvedValueOnce('Updated answer.');
        const {input, send, code} = setup();
        fireEvent.change(input, {target: {value: question}});
        await act(async () => send());
        fireEvent.change(input, {target: {value: 'Give me two options'}});
        await act(async () => send());
        fireEvent.click(screen.getByRole('button', {name: /ai.chooseSql/}));
        fireEvent.click(screen.getAllByRole('option')[1]);
        const log = screen.getByRole('log');
        const transcript = log.textContent;
        const first = screen.getByRole('button', {name: 'Reuse instruction from message 1'});
        const second = screen.getByRole('button', {name: 'Reuse instruction from message 2'});
        await user.click(first);
        expect(input).toHaveValue(question);
        expect(input).toHaveFocus();
        expect(input.selectionStart).toBe(question.length);
        expect(input.selectionEnd).toBe(question.length);
        expect(first).toBeDisabled();
        expect(second).toBeDisabled();
        expect(log.textContent).toBe(transcript);
        expect(code.executeEdits).not.toHaveBeenCalled();
        expect(call).toHaveBeenCalledTimes(4);

        await user.keyboard(' Please.{Enter}');
        expect(call).toHaveBeenCalledTimes(6);
        const request = call.mock.lastCall?.[1].req;
        expect(request).toMatchObject({provider: 'ollama', model: 'test-model'});
        expect(JSON.parse(request.prompt)).toMatchObject({
            request: question + ' Please.',
            selectedSql: 'SELECT amount FROM orders',
            proposedSql: 'SELECT 2',
            history: [
                {request: question, reply: 'The order total.'},
                {request: 'Give me two options', reply: 'SELECT 2', explanation: 'Two options.'},
            ],
        });
    });

    it('reuses a chart instruction by keyboard without generating another chart', async () => {
        const user = userEvent.setup();
        const {input, send, onShowChart} = setup({
            columns: ['item', 'total'],
            rows: [['A', 1]],
            affected_rows: 0,
        });
        call.mockResolvedValueOnce('schema').mockResolvedValueOnce(
            '{"action":"chart","type":"bar","labelIndex":0,"valueIndices":[1]}',
        );
        fireEvent.change(input, {target: {value: 'Plot totals'}});
        await act(async () => send());
        const reuse = screen.getByRole('button', {name: 'Reuse instruction from message 1'});
        act(() => reuse.focus());
        await user.keyboard('{Enter}');
        expect(input).toHaveFocus();
        expect(input).toHaveValue('Plot totals');
        expect(input.selectionStart).toBe(input.value.length);
        expect(input.selectionEnd).toBe(input.value.length);
        expect(onShowChart).toHaveBeenCalledOnce();
        expect(call).toHaveBeenCalledTimes(2);
    });

    it('protects any draft, including whitespace, until it is cleared', async () => {
        call.mockResolvedValueOnce('schema').mockResolvedValueOnce(editReply('SELECT 2'));
        const {input, send} = setup();
        fireEvent.change(input, {target: {value: 'Select two'}});
        await act(async () => send());
        const reuse = screen.getByRole('button', {name: 'Reuse instruction from message 1'});
        for (const value of ['Unfinished draft', '  \n']) {
            fireEvent.change(input, {target: {value}});
            expect(reuse).toBeDisabled();
            fireEvent.click(reuse);
            expect(input).toHaveValue(value);
        }
        fireEvent.change(input, {target: {value: ''}});
        expect(reuse).toBeEnabled();
        fireEvent.click(reuse);
        expect(input).toHaveValue('Select two');
    });

    it('disables reuse even with an empty prompt while a reply is pending', async () => {
        let finish!: (response: string) => void;
        call.mockResolvedValueOnce('schema')
            .mockResolvedValueOnce('The order total.')
            .mockResolvedValueOnce('schema')
            .mockReturnValueOnce(new Promise<string>((resolve) => (finish = resolve)));
        const {input, send} = setup();
        fireEvent.change(input, {target: {value: 'Explain amount'}});
        await act(async () => send());
        const reuse = screen.getByRole('button', {name: 'Reuse instruction from message 1'});
        fireEvent.change(input, {target: {value: 'Select two'}});
        await act(async () => send());
        fireEvent.change(input, {target: {value: ''}});
        expect(reuse).toBeDisabled();
        await act(async () => finish(editReply('SELECT 2')));
        expect(reuse).toBeEnabled();
    });

    it('renders Markdown and keeps a new draft typed during generation', async () => {
        let finish!: (response: string) => void;
        call.mockResolvedValueOnce('schema').mockReturnValueOnce(
            new Promise<string>((resolve) => {
                finish = resolve;
            }),
        );
        const {input, send} = setup();
        fireEvent.change(input, {target: {value: 'Explain each column'}});
        await act(async () => send());
        expect(input).not.toHaveAttribute('readonly');
        fireEvent.change(input, {target: {value: 'Make a chart next'}});
        await act(async () =>
            finish(
                '**Columns**\n\n|Name|Meaning|\n|---|---|\n|amount|Revenue|\n\n```sql\nSELECT amount FROM orders\n```',
            ),
        );
        expect(screen.getByText('Columns').tagName).toBe('STRONG');
        expect(screen.getByRole('table')).toHaveTextContent('Revenue');
        expect(screen.queryByRole('button', {name: 'ai.replaceSelection'})).not.toBeInTheDocument();
        expect(input).toHaveValue('Make a chart next');
    });

    it('continues to accept chart requests when the original SQL was edited', async () => {
        const {code, input, change, model, send, onShowChart} = setup({
            columns: ['item', 'total'],
            rows: [
                ['A', 1],
                ['B', 2],
            ],
            affected_rows: 0,
        });
        model.getValueInRange.mockReturnValue('SELECT updated');
        act(change);
        call.mockResolvedValueOnce('schema').mockResolvedValueOnce(
            '{"action":"chart","type":"bar","labelIndex":0,"valueIndices":[1]}',
        );
        fireEvent.change(input, {target: {value: 'Show the loaded totals'}});
        expect(screen.getByRole('button', {name: 'ai.send'})).toBeEnabled();
        await act(async () => send());
        expect(onShowChart).toHaveBeenCalledOnce();
        expect(code.executeEdits).not.toHaveBeenCalled();
    });

    it('blocks a proposal while its SQL is changed and returns focus to Monaco on Escape', async () => {
        call.mockResolvedValueOnce('Table orders').mockResolvedValueOnce(editReply('SELECT 2'));
        const {input, send, model, target, code, change, onClose, unmount} = setup();
        fireEvent.change(input, {target: {value: 'Select two'}});
        send();
        const replace = await screen.findByRole('button', {name: 'ai.replaceSelection'});
        act(change);
        expect(replace).toBeEnabled();
        model.getValueInRange.mockReturnValueOnce('SELECT total FROM orders');
        act(change);
        expect(replace).toBeDisabled();
        expect(screen.getByRole('alert')).toHaveTextContent('ai.staleSelection');
        // Undoing the change makes the proposal usable again.
        act(change);
        expect(replace).toBeEnabled();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        fireEvent.keyDown(input, {key: 'Escape'});
        expect(code.executeEdits).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(code.focus).toHaveBeenCalledTimes(1);
        expect(target.set).toHaveBeenCalledTimes(1);
        unmount();
        expect(target.clear).toHaveBeenCalledTimes(1);
    });

    it('shows what changes and lets the user pick one of several SQL blocks', async () => {
        call.mockResolvedValueOnce('Table orders')
            .mockResolvedValueOnce(
                editReply(
                    '```sql\nSELECT amount FROM orders\nWHERE paid = 1\n```\nIndex:\n```sql\nCREATE INDEX i ON orders (paid)\n```',
                ),
            )
            .mockResolvedValue('');
        const {input, send, code, container} = setup();
        fireEvent.change(input, {target: {value: 'Only paid'}});
        send();
        const picker = await screen.findByRole('button', {name: /ai.chooseSql/});
        const lines = (tag: string) =>
            Array.from(container.querySelectorAll(`${tag} code`), (line) => line.textContent);
        expect(lines('ins')).toEqual(['WHERE paid = 1']);
        expect(lines('del')).toEqual([]);

        fireEvent.click(picker);
        expect(screen.getAllByRole('option')).toHaveLength(3);
        fireEvent.click(screen.getAllByRole('option')[1]);
        expect(lines('ins')).toEqual(['CREATE INDEX i ON orders (paid)']);
        expect(lines('del')).toEqual(['SELECT amount FROM orders']);

        // A follow-up refines the chosen block, and Replace applies it.
        fireEvent.change(input, {target: {value: 'Rename it'}});
        await act(async () => send());
        expect(call.mock.calls[3][1].req.prompt).toContain('CREATE INDEX i ON orders (paid)');
        expect(call.mock.calls[3][1].req.prompt).not.toContain('WHERE paid = 1');
        fireEvent.click(screen.getByRole('button', {name: 'ai.replaceSelection'}));
        expect(code.executeEdits).toHaveBeenCalledExactlyOnceWith('ai.editSelection', [
            expect.objectContaining({text: 'CREATE INDEX i ON orders (paid)'}),
        ]);
    });
});
