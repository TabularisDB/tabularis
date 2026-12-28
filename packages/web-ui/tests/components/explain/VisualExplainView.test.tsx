import {act, fireEvent, render, screen} from '@testing-library/react';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {ExplainPlan} from '@tabularis/explain';
import {save} from '@tauri-apps/plugin-dialog';
import {writeFile} from '@tauri-apps/plugin-fs';
import {writeText} from '@tauri-apps/plugin-clipboard-manager';
import {VisualExplainView} from '@/components/explain/VisualExplainView';
import {AlertContext} from '@/contexts/AlertContext';
import type {AlertContextType} from '@/contexts/AlertContext';
import {Modal} from '@/components/ui/Modal';
import {ToastContext} from '@/contexts/ToastContext';
import type {ToastContextType} from '@/contexts/ToastContext';

vi.mock('@tauri-apps/plugin-dialog', () => ({save: vi.fn()}));
vi.mock('@tauri-apps/plugin-fs', () => ({writeFile: vi.fn(), readFile: vi.fn()}));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({
    writeText: vi.fn(),
    readText: vi.fn(),
    writeHtml: vi.fn(),
}));
// Saves go through the platform download, which writes the encoded bytes.
vi.mock('@/hooks/usePlatformCapabilities', () => import('../../support/tauriBackedHooks'));
vi.mock('lucide-react', () => vi.importActual('lucide-react'));

vi.mock('@/themes/themeUtils', () => ({
    loadMonacoTheme: vi.fn(),
}));

vi.mock('@/themes/themeRuntime', () => ({
    getMonacoThemeId: vi.fn().mockReturnValue('vs-dark'),
}));

vi.mock('@/hooks/useEditorTheme', () => ({
    useEditorTheme: () => ({id: 'dark'}),
}));

vi.mock('@/components/ui/LazyMonaco', () => ({
    MonacoEditor: ({value, language}: {value: string; language: string}) => (
        <div data-testid="monaco-editor" data-language={language}>
            {value}
        </div>
    ),
}));

class ResizeObserverMock {
    observe() {}
    unobserve() {}
    disconnect() {}
}
vi.stubGlobal('ResizeObserver', ResizeObserverMock);

const mockSave = vi.mocked(save);
const mockWriteFile = vi.mocked(writeFile);
const mockWriteText = vi.mocked(writeText);
const encode = (text: string) => new TextEncoder().encode(text);
const showAlert = vi.fn<AlertContextType['showAlert']>();
const showToast = vi.fn<ToastContextType['showToast']>();

function createTestPlan(rawOutput?: string): ExplainPlan {
    return {
        root: {
            id: 'test-root',
            node_type: 'Seq Scan',
            relation: 'users',
            startup_cost: null,
            total_cost: null,
            plan_rows: null,
            actual_rows: null,
            actual_time_ms: null,
            actual_loops: null,
            buffers_hit: null,
            buffers_read: null,
            filter: null,
            index_condition: null,
            join_type: null,
            hash_condition: null,
            extra: {},
            children: [],
        },
        planning_time_ms: null,
        execution_time_ms: null,
        original_query: 'SELECT 1',
        driver: 'postgres',
        has_analyze_data: false,
        raw_output: rawOutput ?? null,
    };
}

describe('VisualExplainView raw plan save', () => {
    beforeEach(() => {
        mockSave.mockReset();
        mockWriteFile.mockReset();
        showAlert.mockReset();
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('renders Save raw plan button and disables it when raw_output is absent', () => {
        const plan = createTestPlan(undefined);
        render(
            <AlertContext.Provider value={{showAlert}}>
                <VisualExplainView
                    plan={plan}
                    isLoading={false}
                    error={null}
                    viewMode="raw"
                    onViewModeChange={vi.fn()}
                    selectedNodeId={null}
                    onSelectNode={vi.fn()}
                    aiEnabled={false}
                />
            </AlertContext.Provider>,
        );

        const button = screen.getByRole('button', {
            name: 'editor.visualExplain.saveRawPlan',
        });
        expect(button).toBeInTheDocument();
        expect(button).toBeDisabled();
        expect(screen.getByText('editor.visualExplain.noRawOutput')).toBeInTheDocument();
    });

    it('enables button and writes original raw content when dialog succeeds', async () => {
        const rawContent = '{"query_block":{"cost":42}}';
        const plan = createTestPlan(rawContent);
        mockSave.mockResolvedValue('/path/to/plan.json');
        mockWriteFile.mockResolvedValue(undefined);

        render(
            <AlertContext.Provider value={{showAlert}}>
                <VisualExplainView
                    plan={plan}
                    isLoading={false}
                    error={null}
                    viewMode="raw"
                    onViewModeChange={vi.fn()}
                    selectedNodeId={null}
                    onSelectNode={vi.fn()}
                    aiEnabled={false}
                />
            </AlertContext.Provider>,
        );

        const button = screen.getByRole('button', {
            name: 'editor.visualExplain.saveRawPlan',
        });
        expect(button).not.toBeDisabled();

        await act(async () => {
            fireEvent.click(button);
        });

        expect(mockSave).toHaveBeenCalledWith({
            defaultPath: 'explain.json',
            filters: [
                {name: 'JSON', extensions: ['json']},
                {name: 'All files', extensions: ['*']},
            ],
        });
        expect(mockWriteFile).toHaveBeenCalledWith('/path/to/plan.json', encode(rawContent));
        expect(showAlert).toHaveBeenCalledWith('editor.visualExplain.rawExported', {
            kind: 'info',
        });
    });

    it('captures plan snapshot before awaiting dialog so later plan replacement does not alter saved content', async () => {
        const initialRaw = '{"plan": "initial"}';
        const initialPlan = createTestPlan(initialRaw);

        let resolveSave!: (path: string | null) => void;
        mockSave.mockReturnValue(
            new Promise((resolve) => {
                resolveSave = resolve;
            }),
        );
        mockWriteFile.mockResolvedValue(undefined);

        const {rerender} = render(
            <AlertContext.Provider value={{showAlert}}>
                <VisualExplainView
                    plan={initialPlan}
                    isLoading={false}
                    error={null}
                    viewMode="raw"
                    onViewModeChange={vi.fn()}
                    selectedNodeId={null}
                    onSelectNode={vi.fn()}
                    aiEnabled={false}
                />
            </AlertContext.Provider>,
        );

        const button = screen.getByRole('button', {
            name: 'editor.visualExplain.saveRawPlan',
        });

        // Start saving: click begins awaiting the dialog
        act(() => {
            fireEvent.click(button);
        });

        // While awaiting dialog, the parent rerenders with a new plan
        const updatedPlan = createTestPlan('{"plan": "replaced_by_new_query"}');
        rerender(
            <AlertContext.Provider value={{showAlert}}>
                <VisualExplainView
                    plan={updatedPlan}
                    isLoading={false}
                    error={null}
                    viewMode="raw"
                    onViewModeChange={vi.fn()}
                    selectedNodeId={null}
                    onSelectNode={vi.fn()}
                    aiEnabled={false}
                />
            </AlertContext.Provider>,
        );

        // Resolve the dialog picker
        await act(async () => {
            resolveSave('/path/to/exported.json');
        });

        // Must have saved the initial captured raw content, NOT the new plan's content
        expect(mockWriteFile).toHaveBeenCalledWith('/path/to/exported.json', encode(initialRaw));
        expect(showAlert).toHaveBeenCalledWith('editor.visualExplain.rawExported', {
            kind: 'info',
        });
    });

    it('handles dialog cancellation cleanly without writing or alerting', async () => {
        const rawContent = 'Seq Scan on users (cost=0.00..10.00)';
        const plan = createTestPlan(rawContent);
        mockSave.mockResolvedValue(null);

        render(
            <AlertContext.Provider value={{showAlert}}>
                <VisualExplainView
                    plan={plan}
                    isLoading={false}
                    error={null}
                    viewMode="raw"
                    onViewModeChange={vi.fn()}
                    selectedNodeId={null}
                    onSelectNode={vi.fn()}
                    aiEnabled={false}
                />
            </AlertContext.Provider>,
        );

        const button = screen.getByRole('button', {
            name: 'editor.visualExplain.saveRawPlan',
        });

        await act(async () => {
            fireEvent.click(button);
        });

        expect(mockSave).toHaveBeenCalled();
        expect(mockWriteFile).not.toHaveBeenCalled();
        expect(showAlert).not.toHaveBeenCalled();
    });

    it('handles write failure by logging error and showing error alert', async () => {
        const rawContent = '{"cost": 100}';
        const plan = createTestPlan(rawContent);
        mockSave.mockResolvedValue('/path/to/file.json');
        mockWriteFile.mockRejectedValue(new Error('disk full'));

        render(
            <AlertContext.Provider value={{showAlert}}>
                <VisualExplainView
                    plan={plan}
                    isLoading={false}
                    error={null}
                    viewMode="raw"
                    onViewModeChange={vi.fn()}
                    selectedNodeId={null}
                    onSelectNode={vi.fn()}
                    aiEnabled={false}
                />
            </AlertContext.Provider>,
        );

        const button = screen.getByRole('button', {
            name: 'editor.visualExplain.saveRawPlan',
        });

        await act(async () => {
            fireEvent.click(button);
        });

        expect(mockSave).toHaveBeenCalled();
        expect(mockWriteFile).toHaveBeenCalledWith('/path/to/file.json', encode(rawContent));
        expect(showAlert).toHaveBeenCalledWith('editor.visualExplain.saveRawError', {
            kind: 'error',
        });
        expect(console.error).toHaveBeenCalled();
    });
});

describe('VisualExplainView table CSV export', () => {
    beforeEach(() => {
        mockSave.mockReset();
        mockWriteFile.mockReset();
        showAlert.mockReset();
        showToast.mockReset();
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    function renderTableView() {
        render(
            <AlertContext.Provider value={{showAlert}}>
                <ToastContext.Provider value={{showToast}}>
                    <VisualExplainView
                        plan={createTestPlan()}
                        isLoading={false}
                        error={null}
                        viewMode="table"
                        onViewModeChange={vi.fn()}
                        selectedNodeId={null}
                        onSelectNode={vi.fn()}
                        aiEnabled={false}
                    />
                </ToastContext.Provider>
            </AlertContext.Provider>,
        );

        return screen.getByRole('button', {
            name: 'editor.visualExplain.exportCsv',
        });
    }

    it('shows a success toast, not a modal alert, once the file is written', async () => {
        mockSave.mockResolvedValue('/path/to/plan.csv');
        mockWriteFile.mockResolvedValue(undefined);
        const button = renderTableView();

        await act(async () => {
            fireEvent.click(button);
        });

        expect(mockSave).toHaveBeenCalledWith(
            expect.objectContaining({
                defaultPath: 'explain-plan.csv',
                filters: [{name: 'CSV', extensions: ['csv']}],
            }),
        );
        expect(mockWriteFile).toHaveBeenCalledTimes(1);
        const [path, bytes] = mockWriteFile.mock.calls[0];
        expect(path).toBe('/path/to/plan.csv');
        expect(new TextDecoder().decode(bytes as Uint8Array)).toMatch(
            /^index,depth,node_type,relation,startup_cost,total_cost,/,
        );
        expect(showToast).toHaveBeenCalledWith('editor.visualExplain.exportCsvSuccess', {
            kind: 'success',
        });
        expect(showAlert).not.toHaveBeenCalled();
    });

    it('shows no feedback when the save dialog is cancelled', async () => {
        mockSave.mockResolvedValue(null);
        const button = renderTableView();

        await act(async () => {
            fireEvent.click(button);
        });

        expect(mockSave).toHaveBeenCalled();
        expect(mockWriteFile).not.toHaveBeenCalled();
        expect(showToast).not.toHaveBeenCalled();
        expect(showAlert).not.toHaveBeenCalled();
    });

    it('includes the underlying reason in a persistent error toast when the write fails', async () => {
        mockSave.mockResolvedValue('/read-only/plan.csv');
        mockWriteFile.mockRejectedValue(new Error('permission denied'));
        const button = renderTableView();

        await act(async () => {
            fireEvent.click(button);
        });

        expect(showToast).toHaveBeenCalledWith('permission denied', {
            title: 'editor.visualExplain.exportCsvError',
            kind: 'error',
            duration: 0,
        });
        expect(showAlert).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalled();
        // The button is usable again for a retry.
        expect(button).not.toBeDisabled();
    });

    it('reports a plain string rejection from Tauri as the reason', async () => {
        mockSave.mockResolvedValue('/path/to/plan.csv');
        mockWriteFile.mockRejectedValue('forbidden path: /path/to/plan.csv');
        const button = renderTableView();

        await act(async () => {
            fireEvent.click(button);
        });

        expect(showToast).toHaveBeenCalledWith(
            'forbidden path: /path/to/plan.csv',
            expect.objectContaining({kind: 'error'}),
        );
    });
});

describe('VisualExplainView node details copy', () => {
    beforeEach(() => {
        mockWriteText.mockReset();
        showAlert.mockReset();
        showToast.mockReset();
        vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    it('renders disabled Copy Details button when no node is selected', () => {
        const plan = createTestPlan();
        render(
            <AlertContext.Provider value={{showAlert}}>
                <ToastContext.Provider value={{showToast}}>
                    <VisualExplainView
                        plan={plan}
                        isLoading={false}
                        error={null}
                        viewMode="graph"
                        onViewModeChange={vi.fn()}
                        selectedNodeId={null}
                        onSelectNode={vi.fn()}
                        aiEnabled={false}
                    />
                </ToastContext.Provider>
            </AlertContext.Provider>,
        );

        const copyButton = screen.getByRole('button', {
            name: 'editor.visualExplain.copyDetails',
        });
        expect(copyButton).toBeInTheDocument();
        expect(copyButton).toBeDisabled();
    });

    it('enables Copy Details button and writes formatted text to platform clipboard when a node is selected', async () => {
        mockWriteText.mockResolvedValue(undefined);
        const plan = createTestPlan();
        const rootId = plan.root.id;

        render(
            <AlertContext.Provider value={{showAlert}}>
                <ToastContext.Provider value={{showToast}}>
                    <VisualExplainView
                        plan={plan}
                        isLoading={false}
                        error={null}
                        viewMode="graph"
                        onViewModeChange={vi.fn()}
                        selectedNodeId={rootId}
                        onSelectNode={vi.fn()}
                        aiEnabled={false}
                    />
                </ToastContext.Provider>
            </AlertContext.Provider>,
        );

        const copyButton = screen.getByRole('button', {
            name: 'editor.visualExplain.copyDetails',
        });
        expect(copyButton).toBeEnabled();

        await act(async () => {
            fireEvent.click(copyButton);
        });

        expect(mockWriteText).toHaveBeenCalledTimes(1);
        const [copiedText] = mockWriteText.mock.calls[0];
        expect(copiedText).toMatch(/(Operation|editor\.visualExplain\.nodeType): Seq Scan/);
        expect(copiedText).toMatch(/(Table|editor\.visualExplain\.relation): users/);

        expect(showToast).toHaveBeenCalledWith('editor.visualExplain.detailsCopied', {
            kind: 'success',
        });
        expect(screen.getByText('editor.visualExplain.copied')).toBeInTheDocument();
    });

    it('handles clipboard rejection with error toast and logs the failure', async () => {
        mockWriteText.mockRejectedValue(new Error('clipboard permission denied'));
        const plan = createTestPlan();
        const rootId = plan.root.id;

        render(
            <AlertContext.Provider value={{showAlert}}>
                <ToastContext.Provider value={{showToast}}>
                    <VisualExplainView
                        plan={plan}
                        isLoading={false}
                        error={null}
                        viewMode="graph"
                        onViewModeChange={vi.fn()}
                        selectedNodeId={rootId}
                        onSelectNode={vi.fn()}
                        aiEnabled={false}
                    />
                </ToastContext.Provider>
            </AlertContext.Provider>,
        );

        const copyButton = screen.getByRole('button', {
            name: 'editor.visualExplain.copyDetails',
        });

        await act(async () => {
            fireEvent.click(copyButton);
        });

        expect(mockWriteText).toHaveBeenCalledTimes(1);
        expect(showToast).toHaveBeenCalledWith('editor.visualExplain.copyDetailsFailed', {
            kind: 'error',
        });
        expect(screen.queryByText('editor.visualExplain.copied')).not.toBeInTheDocument();
        expect(console.error).toHaveBeenCalled();
    });
});

describe('VisualExplainView plan search inside a modal', () => {
    it('clears the search on Escape and only then lets the modal close', () => {
        const onClose = vi.fn();
        render(
            <AlertContext.Provider value={{showAlert}}>
                <ToastContext.Provider value={{showToast}}>
                    <Modal isOpen onClose={onClose}>
                        <VisualExplainView
                            plan={createTestPlan()}
                            isLoading={false}
                            error={null}
                            viewMode="graph"
                            onViewModeChange={vi.fn()}
                            selectedNodeId={null}
                            onSelectNode={vi.fn()}
                            aiEnabled={false}
                        />
                    </Modal>
                </ToastContext.Provider>
            </AlertContext.Provider>,
        );
        const box = screen.getByRole('textbox', {name: 'editor.visualExplain.search.label'});

        fireEvent.change(box, {target: {value: 'users'}});
        fireEvent.keyDown(box, {key: 'Escape'});
        expect(box).toHaveValue('');
        expect(onClose).not.toHaveBeenCalled();

        fireEvent.keyDown(box, {key: 'Escape'});
        expect(onClose).toHaveBeenCalledTimes(1);
    });
});
