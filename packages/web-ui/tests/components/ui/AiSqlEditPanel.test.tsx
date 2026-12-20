import {act, fireEvent, render, screen} from '@testing-library/react';
import type {editor} from 'monaco-editor';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {AiSqlEditPanel} from '@/components/ui/AiSqlEditPanel';
import {captureSqlSelection} from '@/utils/aiSqlEdit';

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
    const model = {
        getVersionId: vi.fn(() => 1),
        getValueInRange: () => 'SELECT amount FROM orders',
        isDisposed: () => false,
    };
    let changed = () => {};
    const code = {
        getModel: () => model,
        getSelections: () => [{}],
        getRawOptions: () => ({}),
        onDidChangeModelContent: (listener: () => void) => {
            changed = listener;
            return {dispose: vi.fn()};
        },
        onDidChangeModel: () => ({dispose: vi.fn()}),
        executeEdits: vi.fn(),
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
            dialect="mssql"
            onClose={onClose}
        />,
    );
    const input = screen.getByRole('textbox');
    const send = () => fireEvent.keyDown(input, {key: 'Enter'});
    return {code, model, input, send, onClose, change: () => changed(), ...view};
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

    it('blocks stale proposals and returns focus to Monaco on Escape', async () => {
        call.mockResolvedValueOnce('Table orders').mockResolvedValueOnce('SELECT 2');
        const {input, send, model, code, change, onClose} = setup();
        fireEvent.change(input, {target: {value: 'Select two'}});
        send();
        const replace = await screen.findByRole('button', {name: 'ai.replaceSelection'});
        model.getVersionId.mockReturnValue(2);
        act(change);
        expect(replace).toBeDisabled();
        expect(screen.getByRole('alert')).toHaveTextContent('ai.staleSelection');
        fireEvent.keyDown(input, {key: 'Escape'});
        expect(code.executeEdits).not.toHaveBeenCalled();
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(code.focus).toHaveBeenCalledTimes(1);
    });
});
