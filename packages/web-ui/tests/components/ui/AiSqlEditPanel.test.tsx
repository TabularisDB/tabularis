import {act, fireEvent, render, screen} from '@testing-library/react';
import type {editor} from 'monaco-editor';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {AiSqlEditPanel} from '@/components/ui/AiSqlEditPanel';
import {captureSqlSelection} from '@/utils/aiSqlEdit';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';

const call = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useTabularisClient', () => ({useTabularisClient: () => ({call})}));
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

function setup() {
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
    const view = render(
        <AiSqlEditPanel
            docked
            selection={selection}
            connectionId="plugin-connection"
            database="sales"
            schema="store"
            syntax={resolveSqlSyntax({sql_dialect: 'mssql'})}
            onClose={onClose}
        />,
    );
    const input = screen.getByRole('textbox');
    const send = () => fireEvent.keyDown(input, {key: 'Enter'});
    return {code, model, target, input, send, onClose, change: () => changed(), ...view};
}

describe('AiSqlEditPanel', () => {
    beforeEach(() => call.mockReset());

    it('waits for explicit submission and lets the user retry a failed schema lookup', async () => {
        call.mockRejectedValueOnce(new Error('Schema unavailable'))
            .mockResolvedValueOnce('Table orders')
            .mockResolvedValueOnce('SELECT TOP 10 amount FROM orders');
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
        await act(async () => retry('SELECT 2'));
        expect(screen.getByText('SELECT 2')).toBeInTheDocument();
        expect(code.executeEdits).not.toHaveBeenCalled();
    });

    it('blocks a proposal while its SQL is changed and returns focus to Monaco on Escape', async () => {
        call.mockResolvedValueOnce('Table orders').mockResolvedValueOnce('SELECT 2');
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
                '```sql\nSELECT amount FROM orders\nWHERE paid = 1\n```\nIndex:\n```sql\nCREATE INDEX i ON orders (paid)\n```',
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
