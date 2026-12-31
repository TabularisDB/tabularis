import {describe, it, expect, vi, beforeEach, afterEach, type Mock} from 'vitest';
import {render, screen, fireEvent, act, waitFor} from '@testing-library/react';
import {SqlEditorWrapper} from '@/components/ui/SqlEditorWrapper';
import {flushPendingEditorChanges} from '@/utils/pendingEditorChanges';
import {SettingsContext, DEFAULT_SETTINGS} from '@/contexts/SettingsContext';
import {CommandPaletteDispatchContext} from '@/contexts/CommandPaletteContext';
import {ToastContext} from '@/contexts/ToastContext';
import type {ReactNode} from 'react';
import type * as Monaco from 'monaco-editor';

interface MonacoEditorMockProps {
    onChange?: (value: string) => void;
    beforeMount?: (monaco: unknown) => void;
    onMount?: (editor: unknown, monaco: unknown) => void;
    defaultValue?: string;
    options?: {
        minimap?: {enabled?: boolean};
        acceptSuggestionOnEnter?: string;
        folding?: boolean;
        glyphMargin?: boolean;
        showFoldingControls?: string;
        renderControlCharacters?: boolean;
        renderWhitespace?: string;
        unicodeHighlight?: {invisibleCharacters?: boolean; ambiguousCharacters?: boolean};
    };
}

interface MonacoKeyDownEventMock {
    browserEvent: KeyboardEvent;
    preventDefault: () => void;
    stopPropagation: () => void;
}

const monacoRenderState = vi.hoisted(() => ({
    beforeMount: undefined as MonacoEditorMockProps['beforeMount'],
    onMount: undefined as MonacoEditorMockProps['onMount'],
}));
const registerSqlFoldingProviderMock = vi.hoisted(() => vi.fn());
const setSqlFoldingDialectMock = vi.hoisted(() => vi.fn());
const installSqlFoldPreviewMock = vi.hoisted(() => vi.fn(() => ({dispose: vi.fn()})));
const installSqlEditorBookmarksMock = vi.hoisted(() => vi.fn(() => ({dispose: vi.fn()})));
const statementRunButtonsDisposeMock = vi.hoisted(() => vi.fn());
const installStatementRunButtonsMock = vi.hoisted(() =>
    vi.fn((_editor: unknown, _monaco: unknown, _options: unknown) => ({
        dispose: statementRunButtonsDisposeMock,
    })),
);
const matchesShortcutMock = vi.hoisted(() =>
    vi.fn<(event: KeyboardEvent, id: string) => boolean>(),
);
const togglePaletteMock = vi.hoisted(() => vi.fn());
const initVimModeMock = vi.hoisted(() => vi.fn(() => ({dispose: vi.fn()})));
// jsdom has no layout, so the virtualiser would render no rows: show every one.
vi.mock('@tanstack/react-virtual', () => ({
    useVirtualizer: ({count}: {count: number}) => ({
        getVirtualItems: () =>
            Array.from({length: count}, (_, index) => ({index, start: index * 28})),
        getTotalSize: () => count * 28,
        measureElement: () => undefined,
        scrollToIndex: vi.fn(),
    }),
}));

vi.mock('monaco-vim', () => ({initVimMode: initVimModeMock}));
const closePaletteMock = vi.hoisted(() => vi.fn());

vi.mock('@/hooks/usePlatformCapabilities', () => ({
    usePlatformCapabilities: () => ({
        readClipboard: vi.fn().mockResolvedValue(''),
        writeClipboard: vi.fn().mockResolvedValue(undefined),
    }),
}));

// Mock MonacoEditor
vi.mock('@/components/ui/LazyMonaco', async () => {
    return {
        MonacoEditor: ({
            onChange,
            beforeMount,
            onMount,
            defaultValue,
            options,
        }: MonacoEditorMockProps) => {
            monacoRenderState.beforeMount = beforeMount;
            monacoRenderState.onMount = onMount;
            return (
                <textarea
                    data-testid="monaco-editor"
                    data-minimap={String(options?.minimap?.enabled)}
                    data-accept-suggestion-on-enter={options?.acceptSuggestionOnEnter}
                    data-folding={String(options?.folding)}
                    data-glyph-margin={String(options?.glyphMargin)}
                    data-folding-controls={options?.showFoldingControls}
                    data-render-control-characters={String(options?.renderControlCharacters)}
                    data-render-whitespace={options?.renderWhitespace}
                    data-highlight-invisible={String(
                        options?.unicodeHighlight?.invisibleCharacters,
                    )}
                    data-highlight-ambiguous={String(
                        options?.unicodeHighlight?.ambiguousCharacters,
                    )}
                    defaultValue={defaultValue}
                    onChange={(e) => onChange?.(e.target.value)}
                />
            );
        },
    };
});

// Mock useTheme hook
vi.mock('@/hooks/useTheme', () => ({
    useTheme: vi.fn(() => ({
        currentTheme: {id: 'tabularis-dark'},
    })),
}));

// Mock useKeybindings hook
vi.mock('@/hooks/useKeybindings', () => ({
    useKeybindings: vi.fn(() => ({
        matchesShortcut: matchesShortcutMock,
    })),
}));

// Mock themeUtils
vi.mock('@/themes/themeUtils', () => ({
    loadMonacoTheme: vi.fn(),
}));

vi.mock('@/utils/sqlFolding', () => ({
    registerSqlFoldingProvider: registerSqlFoldingProviderMock,
    setSqlFoldingDialect: setSqlFoldingDialectMock,
}));

vi.mock('@/utils/sqlFoldPreview', () => ({
    installSqlFoldPreview: installSqlFoldPreviewMock,
}));

vi.mock('@/utils/sqlEditorBookmarks', async (importOriginal) => ({
    ...(await importOriginal<typeof import('@/utils/sqlEditorBookmarks')>()),
    installSqlEditorBookmarks: installSqlEditorBookmarksMock,
}));

vi.mock('@/utils/sqlStatementRunButtons', () => ({
    installStatementRunButtons: installStatementRunButtonsMock,
    STATEMENT_RUN_BUTTONS_DEBOUNCE_MS: 150,
}));

// Mock monaco KeyMod and KeyCode
vi.mock('monaco-editor', () => ({
    KeyMod: {CtrlCmd: 2048},
    KeyCode: {Enter: 3},
}));

const settingsValue = {
    settings: DEFAULT_SETTINGS,
    updateSetting: vi.fn(),
    updateSettings: vi.fn(),
    isLoading: false,
    isLanguageReady: true,
    isLanguageSettled: true,
};

const wrapper = ({children}: {children: ReactNode}) => (
    <SettingsContext.Provider value={settingsValue}>
        <CommandPaletteDispatchContext.Provider
            value={{
                openPalette: vi.fn(),
                closePalette: closePaletteMock,
                togglePalette: togglePaletteMock,
            }}
        >
            {children}
        </CommandPaletteDispatchContext.Provider>
    </SettingsContext.Provider>
);

const standaloneWrapper = ({children}: {children: ReactNode}) => (
    <SettingsContext.Provider value={settingsValue}>{children}</SettingsContext.Provider>
);

describe('SqlEditorWrapper', () => {
    const mockOnChange = vi.fn();
    const mockOnRun = vi.fn();
    const mockOnMount = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();
        monacoRenderState.beforeMount = undefined;
        monacoRenderState.onMount = undefined;
        matchesShortcutMock.mockReturnValue(false);
        settingsValue.settings = DEFAULT_SETTINGS;
    });

    const mountCapturedEditor = () => {
        const keyDownHandlers: Array<(event: MonacoKeyDownEventMock) => void> = [];
        const addAction = vi.fn().mockImplementation(() => ({dispose: vi.fn()}));
        const onDidDispose = vi.fn();
        const addCommand = vi.fn();
        const trigger = vi.fn();
        const editor = {
            addAction,
            addCommand,
            onDidDispose,
            dispose: vi.fn(),
            getContribution: vi.fn(() => null),
            getModel: vi.fn(() => null),
            getSelection: vi.fn(() => null),
            getPosition: vi.fn(() => null),
            createDecorationsCollection: vi.fn(() => ({clear: vi.fn(), set: vi.fn()})),
            onDidChangeCursorSelection: vi.fn(),
            onDidChangeModelContent: vi.fn(),
            onKeyDown: vi.fn((handler: (event: MonacoKeyDownEventMock) => void) => {
                keyDownHandlers.push(handler);
                return {dispose: vi.fn()};
            }),
            trigger,
        };
        const monaco = {
            KeyMod: {CtrlCmd: 1, Shift: 2, Alt: 4},
            languages: {registerRenameProvider: vi.fn(() => ({dispose: vi.fn()}))},
            KeyCode: {KeyX: 8, KeyC: 16, KeyV: 32, Enter: 64, KeyF: 128, KeyA: 256, F2: 512},
        };

        act(() => {
            monacoRenderState.onMount?.(editor, monaco);
        });

        return {addAction, addCommand, onDidDispose, keyDownHandlers, trigger, editor, monaco};
    };

    it('scopes both run shortcuts to the mounted editor and releases them on disposal', () => {
        const onRunAll = vi.fn();
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                onRunAll={onRunAll}
            />,
            {wrapper},
        );
        const {addAction, addCommand, onDidDispose} = mountCapturedEditor();
        const bindings = [
            {binding: 1 | 64, label: 'sidebar.runQuery'},
            {binding: 1 | 2 | 64, label: 'editor.runAll'},
        ];
        const actions = addAction.mock.calls.map(([action]) => action);
        const indices = bindings.map(({binding, label}) => {
            expect(addCommand.mock.calls.some(([key]) => key === binding)).toBe(false);
            const index = actions.findIndex((action) => action.keybindings?.includes(binding));
            expect(index).toBeGreaterThanOrEqual(0);
            expect(actions[index].label).toBe(label);
            actions[index].run();
            return index;
        });
        expect(mockOnRun).toHaveBeenCalledTimes(1);
        expect(onRunAll).toHaveBeenCalledTimes(1);
        onDidDispose.mock.calls[0][0]();
        for (const index of indices) {
            expect(addAction.mock.results[index].value.dispose).toHaveBeenCalledOnce();
        }
    });

    describe('Select current statement', () => {
        const registerAction = (dialect = 'postgres') => {
            render(
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    dialect={dialect}
                />,
                {wrapper},
            );
            const {addAction} = mountCapturedEditor();
            const action = addAction.mock.calls
                .map(
                    ([descriptor]) =>
                        descriptor as {
                            id: string;
                            label: string;
                            contextMenuGroupId: string;
                            run: (ed: unknown) => void;
                        },
                )
                .find((descriptor) => descriptor.id === 'tabularis.selectCurrentStatement');
            expect(action).toMatchObject({
                label: 'editor.selectCurrentStatement',
                contextMenuGroupId: '1_modification',
            });
            if (!action) throw new Error('statement selection action was not registered');
            return action;
        };

        const statementEditor = (sql: string, offset: number) => {
            const getPositionAt = (at: number) => {
                const lines = model.getValue().slice(0, at).split('\n');
                return {lineNumber: lines.length, column: lines[lines.length - 1].length + 1};
            };
            const model = {
                getValue: vi.fn(() => sql),
                getVersionId: vi.fn(() => 1),
                getOffsetAt: () => offset,
                getPositionAt,
            };
            return {
                model,
                getModel: vi.fn(() => model),
                getPosition: vi.fn(() => getPositionAt(offset)),
                setSelection: vi.fn(),
                focus: vi.fn(),
            };
        };

        it.each([true, false])(
            'selects the parsed statement with cursor execution set to %s',
            (runStatementUnderCursor) => {
                settingsValue.settings = {...DEFAULT_SETTINGS, runStatementUnderCursor};
                const action = registerAction();
                const sql = "SELECT 1;\n\n  SELECT 'a;b',\n    '😀' AS value;\nSELECT 3;";
                const ed = statementEditor(sql, sql.indexOf('😀'));

                action.run(ed);

                expect(ed.setSelection).toHaveBeenCalledExactlyOnceWith({
                    startLineNumber: 3,
                    startColumn: 3,
                    endLineNumber: 4,
                    endColumn: 18,
                });
                expect(ed.focus).toHaveBeenCalledOnce();
                expect(mockOnRun).not.toHaveBeenCalled();
                expect(mockOnChange).not.toHaveBeenCalled();
            },
        );

        it.each([
            ['leading blank line', '\nSELECT 1;', 0],
            ['blank line between statements', 'SELECT 1;\n\nSELECT 2;', 10],
            ['trailing blank line', 'SELECT 1;\n\n', 10],
            ['comment-only buffer', '-- no query\n', 5],
            ['empty buffer', '', 0],
        ])('leaves the selection alone on a %s', (_name, sql, offset) => {
            const action = registerAction();
            const ed = statementEditor(sql, offset);
            action.run(ed);
            expect(ed.setSelection).not.toHaveBeenCalled();
            expect(ed.focus).not.toHaveBeenCalled();
        });

        it.each([0, 4, 8])(
            'selects from the first character to the delimiter at cursor offset %s',
            (offset) => {
                const action = registerAction();
                const ed = statementEditor('SELECT 1;', offset);
                action.run(ed);
                expect(ed.setSelection).toHaveBeenCalledExactlyOnceWith({
                    startLineNumber: 1,
                    startColumn: 1,
                    endLineNumber: 1,
                    endColumn: 9,
                });
            },
        );

        it.each([
            ['after a semicolon', 'SELECT 1;\nSELECT 2;', 9],
            ['after trailing spaces', 'SELECT 1;  \nSELECT 2;', 11],
            ['after a tab', 'SELECT 1;\t', 10],
            ['at the end of the buffer', 'SELECT 1;', 9],
            ['after an unterminated statement', 'SELECT 1  ', 10],
            ['before a CRLF', 'SELECT 1;\r\nSELECT 2;', 9],
        ])('selects the statement when the caret is %s on its own line', (_name, sql, offset) => {
            const action = registerAction();
            const ed = statementEditor(sql, offset);
            action.run(ed);
            expect(ed.setSelection).toHaveBeenCalledExactlyOnceWith({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: 1,
                endColumn: 9,
            });
        });

        it('does not select across a comment-only gap on the statement line', () => {
            const sql = 'SELECT 1; -- comment';
            const action = registerAction();
            const ed = statementEditor(sql, sql.length);
            action.run(ed);
            expect(ed.setSelection).not.toHaveBeenCalled();
        });

        it('refreshes the cached statements after a model edit', () => {
            const action = registerAction();
            const ed = statementEditor('SELECT 1;', 4);
            action.run(ed);
            ed.model.getValue.mockReturnValue('SELECT 123;');
            ed.model.getVersionId.mockReturnValue(2);
            action.run(ed);
            expect(ed.setSelection).toHaveBeenLastCalledWith({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: 1,
                endColumn: 11,
            });
        });

        it('uses the active dialect for semicolons inside PostgreSQL dollar quotes', () => {
            const action = registerAction();
            const sql = 'SELECT $$first; second$$; SELECT 2;';
            const ed = statementEditor(sql, sql.indexOf('second'));
            action.run(ed);
            expect(ed.setSelection).toHaveBeenCalledExactlyOnceWith({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: 1,
                endColumn: 25,
            });
        });

        it('selects an unterminated statement at the end of the buffer without a dialect prop', () => {
            render(<SqlEditorWrapper initialValue="" onChange={mockOnChange} onRun={mockOnRun} />, {
                wrapper,
            });
            const {addAction} = mountCapturedEditor();
            const action = addAction.mock.calls
                .map(([descriptor]) => descriptor as {id: string; run: (ed: unknown) => void})
                .find((descriptor) => descriptor.id === 'tabularis.selectCurrentStatement');
            const ed = statementEditor('SELECT 1', 8);
            expect(action).toBeDefined();
            action?.run(ed);
            expect(ed.setSelection).toHaveBeenCalledExactlyOnceWith({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: 1,
                endColumn: 9,
            });
        });

        it('invalidates the shared cache when the dialect changes without a model edit', () => {
            const {rerender} = render(
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    dialect="postgres"
                />,
                {wrapper},
            );
            const {addAction} = mountCapturedEditor();
            const action = addAction.mock.calls
                .map(([descriptor]) => descriptor as {id: string; run: (ed: unknown) => void})
                .find((descriptor) => descriptor.id === 'tabularis.selectCurrentStatement');
            expect(action).toBeDefined();
            const ed = statementEditor('SELECT 1; SELECT 2;', 12);
            action?.run(ed);
            expect(ed.setSelection).toHaveBeenLastCalledWith({
                startLineNumber: 1,
                startColumn: 11,
                endLineNumber: 1,
                endColumn: 19,
            });
            rerender(
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    dialect="mssql"
                />,
            );
            action?.run(ed);
            expect(ed.setSelection).toHaveBeenLastCalledWith({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: 1,
                endColumn: 20,
            });
        });

        it('invalidates the shared cache when a model is replaced at the same version', () => {
            const action = registerAction();
            action.run(statementEditor('SELECT 1;', 4));
            const ed = statementEditor('SELECT 123;', 4);
            action.run(ed);
            expect(ed.setSelection).toHaveBeenCalledExactlyOnceWith({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: 1,
                endColumn: 11,
            });
        });

        it('does nothing when the model or cursor is unavailable', () => {
            const action = registerAction();
            const setSelection = vi.fn();
            action.run({getModel: () => null, getPosition: () => null, setSelection});
            action.run({getModel: () => ({}), getPosition: () => null, setSelection});
            expect(setSelection).not.toHaveBeenCalled();
        });
    });

    it.each(['none', 'selection', 'all', undefined] as const)(
        'updates whitespace markers live for %s without changing Unicode settings or text',
        (mode) => {
            const sql = 'SELECT  1;\n\t';
            settingsValue.settings = {
                ...DEFAULT_SETTINGS,
                editorRenderWhitespace: undefined,
                editorHighlightInvisibleCharacters: false,
            };
            const {rerender} = render(
                <SqlEditorWrapper initialValue={sql} onChange={mockOnChange} onRun={mockOnRun} />,
                {wrapper},
            );
            const editor = screen.getByTestId('monaco-editor') as HTMLTextAreaElement;
            expect(editor).toHaveAttribute('data-render-whitespace', 'selection');
            editor.setSelectionRange(2, 5);
            mockOnChange.mockClear();
            mockOnRun.mockClear();
            for (const highlight of [false, true]) {
                settingsValue.settings = {
                    ...DEFAULT_SETTINGS,
                    editorRenderWhitespace: mode,
                    editorHighlightInvisibleCharacters: highlight,
                };
                rerender(
                    <SqlEditorWrapper
                        initialValue={sql}
                        onChange={mockOnChange}
                        onRun={mockOnRun}
                    />,
                );
                expect(screen.getByTestId('monaco-editor')).toBe(editor);
                expect(editor).toHaveAttribute('data-render-whitespace', mode ?? 'selection');
                expect(editor).toHaveAttribute('data-highlight-invisible', String(highlight));
                expect(editor).toHaveAttribute('data-highlight-ambiguous', String(highlight));
                expect(editor).toHaveAttribute('data-render-control-characters', String(highlight));
                expect(editor).toHaveValue(sql);
                expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
            }
            expect(mockOnChange).not.toHaveBeenCalled();
            expect(mockOnRun).not.toHaveBeenCalled();
        },
    );

    it('highlights hidden Unicode by default and honors the saved editor setting', () => {
        const {unmount} = render(
            <SqlEditorWrapper initialValue="" onChange={mockOnChange} onRun={mockOnRun} />,
            {wrapper},
        );
        expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
            'data-highlight-invisible',
            'true',
        );
        expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
            'data-highlight-ambiguous',
            'true',
        );
        expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
            'data-render-control-characters',
            'true',
        );
        unmount();

        settingsValue.settings = {...DEFAULT_SETTINGS, editorHighlightInvisibleCharacters: false};
        render(<SqlEditorWrapper initialValue="" onChange={mockOnChange} onRun={mockOnRun} />, {
            wrapper,
        });
        expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
            'data-highlight-invisible',
            'false',
        );
        expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
            'data-highlight-ambiguous',
            'false',
        );
        expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
            'data-render-control-characters',
            'false',
        );
    });

    it.each([
        [
            'tabularis.transformToUppercase',
            'editor.transformToUppercase',
            'editor.action.transformToUppercase',
        ],
        [
            'tabularis.transformToLowercase',
            'editor.transformToLowercase',
            'editor.action.transformToLowercase',
        ],
    ])('registers %s as a selection-only context menu action', (id, label, command) => {
        render(<SqlEditorWrapper initialValue="" onChange={mockOnChange} onRun={mockOnRun} />, {
            wrapper,
        });
        const {addAction} = mountCapturedEditor();
        const action = addAction.mock.calls
            .map(
                ([descriptor]) =>
                    descriptor as {
                        id: string;
                        label: string;
                        contextMenuGroupId?: string;
                        precondition?: string;
                        run: (ed: unknown) => void;
                    },
            )
            .find((descriptor) => descriptor.id === id);
        if (!action) throw new Error(`${id} was not registered`);

        expect(action.label).toBe(label);
        expect(action.contextMenuGroupId).toBe('1_modification');
        expect(action.precondition).toBe('editorHasSelection');

        const ed = {trigger: vi.fn()};
        action.run(ed);
        expect(ed.trigger).toHaveBeenCalledWith('contextmenu', command, null);
    });

    it('cleans only selected SQL code and keeps quoted text unchanged', () => {
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                dialect="postgres"
            />,
            {wrapper},
        );
        const {addAction} = mountCapturedEditor();
        const action = addAction.mock.calls
            .map(([descriptor]) => descriptor as {id: string; run: (ed: unknown) => void})
            .find((descriptor) => descriptor.id === 'tabularis.removeInvisibleSqlCharacters');
        expect(action?.label).toBe('editor.removeInvisibleCharacters');
        if (!action) throw new Error('cleanup action was not registered');

        const sql = "SELECT\u200B 'It’s O’Brien' AS \u201Cid\u201D, \u201Coutside\u201D";
        const comma = sql.indexOf(',');
        const selection = {
            isEmpty: () => false,
            getStartPosition: () => ({lineNumber: 1, column: 1}),
            getEndPosition: () => ({lineNumber: 1, column: comma + 1}),
        };
        const model = {
            getValue: () => sql,
            getOffsetAt: (position: {column: number}) => position.column - 1,
            getPositionAt: (offset: number) => ({lineNumber: 1, column: offset + 1}),
        };
        const edits: Array<{range: {startColumn: number}; text: string}> = [];
        const events: string[] = [];
        const ed = {
            getModel: () => model,
            getSelections: () => [selection],
            pushUndoStop: () => events.push('undo'),
            executeEdits: (_source: string, next: typeof edits) => {
                events.push('edit');
                edits.push(...next);
            },
        };

        action.run(ed);
        expect(events).toEqual(['undo', 'edit', 'undo']);
        expect(edits.map(({range, text}) => [range.startColumn, text])).toEqual([
            [sql.indexOf('\u200B') + 1, ''],
            [sql.indexOf('\u201C') + 1, '"'],
            [sql.indexOf('\u201D') + 1, '"'],
        ]);
    });

    it('cleans the full model with small edits and skips clean text', () => {
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                dialect="postgres"
            />,
            {wrapper},
        );
        const {addAction} = mountCapturedEditor();
        const action = addAction.mock.calls
            .map(([descriptor]) => descriptor as {id: string; run: (ed: unknown) => void})
            .find((descriptor) => descriptor.id === 'tabularis.removeInvisibleSqlCharacters');
        if (!action) throw new Error('cleanup action was not registered');
        let sql = "SELECT\uFEFF 1； '👨‍👩‍👧'";
        const model = {
            getValue: () => sql,
            getPositionAt: (offset: number) => ({lineNumber: 1, column: offset + 1}),
        };
        const executeEdits = vi.fn();
        const pushUndoStop = vi.fn();
        const ed = {
            getModel: () => model,
            getSelections: () => [],
            executeEdits,
            pushUndoStop,
        };
        action.run(ed);
        expect(executeEdits).toHaveBeenCalledTimes(1);
        const edits = executeEdits.mock.calls[0][1] as Array<{
            range: {startColumn: number; endColumn: number};
            text: string;
            forceMoveMarkers: boolean;
        }>;
        expect(
            edits.map(({range, text, forceMoveMarkers}) => [
                sql.slice(range.startColumn - 1, range.endColumn - 1),
                text,
                forceMoveMarkers,
            ]),
        ).toEqual([
            ['\uFEFF', '', false],
            ['；', ';', false],
        ]);
        expect(pushUndoStop).toHaveBeenCalledTimes(2);

        sql = "SELECT 1; '👨‍👩‍👧'";
        action.run(ed);
        expect(executeEdits).toHaveBeenCalledTimes(1);
    });

    it('converts the selection to an SQL list in one undoable edit, only when text is selected', () => {
        render(<SqlEditorWrapper initialValue="" onChange={mockOnChange} onRun={mockOnRun} />, {
            wrapper,
        });
        const {addAction} = mountCapturedEditor();
        const action = addAction.mock.calls
            .map(([descriptor]) => descriptor as {id: string; run: (ed: unknown) => void})
            .find((descriptor) => descriptor.id === 'tabularis.convertSelectionToSqlList');
        if (!action) throw new Error('convert-to-SQL-list action was not registered');
        expect(action).toMatchObject({
            label: 'editor.convertSelectionToSqlList',
            contextMenuGroupId: '1_modification',
            precondition: 'editorHasSelection',
        });

        const steps: string[] = [];
        const selected = {isEmpty: () => false, text: "O'Brien\n42"};
        const blank = {isEmpty: () => false, text: ' \n '};
        const collapsed = {isEmpty: () => true, text: ''};
        const ed = {
            getModel: () => ({getValueInRange: (range: {text: string}) => range.text}),
            getSelections: () => [selected, blank, collapsed],
            pushUndoStop: vi.fn(() => steps.push('undo-stop')),
            executeEdits: vi.fn(() => steps.push('edit')),
        };
        action.run(ed);

        expect(ed.executeEdits).toHaveBeenCalledWith('convertSelectionToSqlList', [
            {range: selected, text: "'O''Brien', '42'", forceMoveMarkers: true},
        ]);
        expect(steps).toEqual(['undo-stop', 'edit', 'undo-stop']);

        ed.getSelections = () => [blank, collapsed];
        ed.executeEdits.mockClear();
        action.run(ed);
        expect(ed.executeEdits).not.toHaveBeenCalled();
    });

    it('registers the SQL actions, which say when they have nothing to do', async () => {
        const showToast = vi.fn();
        render(
            <ToastContext.Provider value={{showToast}}>
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    dialect="mysql"
                />
            </ToastContext.Provider>,
            {wrapper},
        );
        const {addAction} = mountCapturedEditor();
        const actions = addAction.mock.calls.map(
            ([descriptor]) =>
                descriptor as {id: string; label: string; run: (ed: unknown) => unknown},
        );
        const expand = actions.find((a) => a.id === 'tabularis.expandWildcards');
        const insert = actions.find((a) => a.id === 'tabularis.insertSemicolons');
        expect(expand?.label).toBe('editor.expandWildcards');
        expect(insert?.label).toBe('editor.insertSemicolons');
        if (!expand || !insert) throw new Error('SQL actions were not registered');

        const sql = 'SELECT 1;\nSELECT * FROM users';
        const executeEdits = vi.fn(() => true);
        const ed = {
            getModel: () => ({
                getValue: () => sql,
                getVersionId: () => 1,
                getPositionAt: (offset: number) => ({lineNumber: 1, column: offset + 1}),
            }),
            getSelection: () => null,
            pushUndoStop: vi.fn(),
            executeEdits,
        };
        // No connection metadata: the expand action leaves the text alone.
        await expand.run(ed);
        expect(executeEdits).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith('editor.expandWildcardsNothing');

        insert.run(ed);
        expect(executeEdits).toHaveBeenCalledWith('tabularis.insertSemicolons', [
            {
                range: {startLineNumber: 1, startColumn: 30, endLineNumber: 1, endColumn: 30},
                text: ';',
            },
        ]);
        expect(showToast).not.toHaveBeenCalledWith('editor.insertSemicolonsNothing');

        const done = {...ed, getModel: () => ({...ed.getModel(), getValue: () => 'SELECT 1;'})};
        insert.run(done);
        expect(showToast).toHaveBeenCalledWith('editor.insertSemicolonsNothing');
    });

    it('registers qualify and rename alias, with F2 running Monaco rename on its own model', async () => {
        const showToast = vi.fn();
        render(
            <ToastContext.Provider value={{showToast}}>
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    dialect="mysql"
                />
            </ToastContext.Provider>,
            {wrapper},
        );
        const {addAction, editor, monaco} = mountCapturedEditor();
        const actions = addAction.mock.calls.map(
            ([descriptor]) =>
                descriptor as {
                    id: string;
                    label: string;
                    keybindings?: number[];
                    run: (ed: unknown) => unknown;
                },
        );
        const qualify = actions.find((a) => a.id === 'tabularis.qualifyObjectNames');
        const rename = actions.find((a) => a.id === 'tabularis.renameAlias');
        expect(qualify?.label).toBe('editor.qualifyObjectNames');
        expect(rename).toMatchObject({label: 'editor.renameAlias', keybindings: [512]});
        if (!qualify || !rename) throw new Error('SQL actions were not registered');

        // No connection metadata: qualify leaves the text alone.
        const executeEdits = vi.fn();
        await qualify.run({
            getModel: () => ({getValue: () => 'SELECT id FROM users', getVersionId: () => 1}),
            getSelection: () => null,
            executeEdits,
        });
        expect(executeEdits).not.toHaveBeenCalled();
        expect(showToast).toHaveBeenCalledWith('editor.qualifyObjectNamesNothing');

        const run = vi.fn();
        const getAction = vi.fn(() => ({run}));
        rename.run({getAction});
        expect(getAction).toHaveBeenCalledWith('editor.action.rename');
        expect(run).toHaveBeenCalledOnce();

        const register = monaco.languages.registerRenameProvider;
        expect(register).toHaveBeenCalledWith('sql', expect.any(Object));
        const disposers = editor.onDidDispose.mock.calls as unknown as Array<[() => void]>;
        for (const [dispose] of disposers) dispose();
        expect(register.mock.results[0].value.dispose).toHaveBeenCalledOnce();
    });

    // Standalone Monaco only logs a rejectReason from provideRenameEdits.
    it('shows a toast when the F2 rename refuses the new name', () => {
        const showToast = vi.fn();
        render(
            <ToastContext.Provider value={{showToast}}>
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    dialect="mysql"
                />
            </ToastContext.Provider>,
            {wrapper},
        );
        const {editor, monaco} = mountCapturedEditor();
        const sql = 'SELECT o.id FROM orders o JOIN users u ON true';
        const model = {
            uri: {path: 'inmemory://1'},
            getValue: () => sql,
            getVersionId: () => 1,
            getOffsetAt: ({column}: {column: number}) => column - 1,
            getPositionAt: (offset: number) => ({lineNumber: 1, column: offset + 1}),
        };
        editor.getModel.mockReturnValue(model as never);
        const register = monaco.languages.registerRenameProvider as unknown as Mock<
            (language: string, provider: Monaco.languages.RenameProvider) => unknown
        >;
        const provider = register.mock.calls[0][1];
        const rename = (newName: string) =>
            provider.provideRenameEdits(
                model as unknown as Monaco.editor.ITextModel,
                {lineNumber: 1, column: 8} as Monaco.Position,
                newName,
                {} as Monaco.CancellationToken,
            );

        expect(rename('u')).toMatchObject({edits: []});
        expect(showToast).toHaveBeenCalledWith('editor.renameAliasNameTaken');
        rename('""');
        expect(showToast).toHaveBeenCalledWith('editor.renameAliasInvalidName');
        showToast.mockClear();
        rename('ord');
        expect(showToast).not.toHaveBeenCalled();
    });

    it('renders with initial value', () => {
        render(
            <SqlEditorWrapper
                initialValue="SELECT * FROM users"
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="test-1"
            />,
            {wrapper},
        );

        expect(screen.getByTestId('monaco-editor')).toHaveValue('SELECT * FROM users');
    });

    it('enables and registers SQL code folding', () => {
        render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={mockOnChange}
                onRun={mockOnRun}
                dialect="postgres"
            />,
            {wrapper},
        );

        expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-folding', 'true');
        expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
            'data-folding-controls',
            'always',
        );

        const monaco = {};
        monacoRenderState.beforeMount?.(monaco);
        expect(registerSqlFoldingProviderMock).toHaveBeenCalledWith(monaco);
    });

    it('keeps the minimap off for older profiles and updates mounted editors both ways', () => {
        settingsValue.settings = {...DEFAULT_SETTINGS, editorMinimap: undefined};
        const editor = (
            <SqlEditorWrapper initialValue="SELECT 1" onChange={mockOnChange} onRun={mockOnRun} />
        );
        const {rerender} = render(editor, {wrapper});
        const mountedEditor = screen.getByTestId('monaco-editor');
        expect(mountedEditor).toHaveAttribute('data-minimap', 'false');

        for (const enabled of [true, false]) {
            settingsValue.settings = {...DEFAULT_SETTINGS, editorMinimap: enabled};
            rerender(editor);
            expect(screen.getByTestId('monaco-editor')).toBe(mountedEditor);
            expect(mountedEditor).toHaveAttribute('data-minimap', String(enabled));
            expect(mountedEditor).toHaveValue('SELECT 1');
        }
    });

    it('allows embedded editors to keep the minimap disabled', () => {
        settingsValue.settings = {...DEFAULT_SETTINGS, editorMinimap: true};
        render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={mockOnChange}
                onRun={mockOnRun}
                height="150px"
                options={{minimap: {enabled: false}}}
            />,
            {wrapper},
        );
        expect(screen.getByTestId('monaco-editor')).toHaveAttribute('data-minimap', 'false');
    });

    it('installs fold previews only when requested', () => {
        render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={mockOnChange}
                onRun={mockOnRun}
                foldPreview
            />,
            {wrapper},
        );

        mountCapturedEditor();
        expect(installSqlFoldPreviewMock).toHaveBeenCalledOnce();
    });

    describe('statement run buttons', () => {
        it('installs gutter buttons that run through onRunStatement', () => {
            const onRunStatement = vi.fn();
            render(
                <SqlEditorWrapper
                    initialValue="SELECT 1;"
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    dialect="postgres"
                    onRunStatement={onRunStatement}
                />,
                {wrapper},
            );
            expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
                'data-glyph-margin',
                'true',
            );

            mountCapturedEditor();

            expect(installStatementRunButtonsMock).toHaveBeenCalledOnce();
            const options = installStatementRunButtonsMock.mock.calls[0][2] as {
                onRun: (sql: string) => void;
                getDialect: () => unknown;
                getLabel: (line: number) => string;
                getTooltip: () => string;
            };
            expect(options.getDialect()).toBe('postgres');
            expect(options.getLabel(3)).toBe('editor.runStatementOnLine');
            expect(options.getTooltip()).toBe('editor.runStatementGutterTooltip');
            options.onRun('SELECT 1');
            expect(onRunStatement).toHaveBeenCalledExactlyOnceWith('SELECT 1');
            expect(mockOnRun).not.toHaveBeenCalled();
        });

        it.each([
            ['without onRunStatement', {dialect: 'postgres'}],
            ['without a dialect', {onRunStatement: vi.fn()}],
        ])('keeps the gutter empty %s', (_name, props) => {
            render(
                <SqlEditorWrapper
                    initialValue="SELECT 1;"
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    {...props}
                />,
                {wrapper},
            );
            expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
                'data-glyph-margin',
                'false',
            );
            mountCapturedEditor();
            expect(installStatementRunButtonsMock).not.toHaveBeenCalled();
        });

        it('removes the buttons when the setting turns them off', () => {
            const props = {
                initialValue: 'SELECT 1;',
                onChange: mockOnChange,
                onRun: mockOnRun,
                dialect: 'postgres',
            };
            const {rerender} = render(<SqlEditorWrapper {...props} onRunStatement={vi.fn()} />, {
                wrapper,
            });
            mountCapturedEditor();
            expect(installStatementRunButtonsMock).toHaveBeenCalledOnce();

            rerender(<SqlEditorWrapper {...props} onRunStatement={undefined} />);

            expect(statementRunButtonsDisposeMock).toHaveBeenCalledOnce();
            expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
                'data-glyph-margin',
                'false',
            );
        });
    });

    it('renders editor component', async () => {
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="test-2"
            />,
            {wrapper},
        );

        // Verify editor is rendered (mock in setup.ts returns null, but component mounts)
        expect(document.body).toBeInTheDocument();
    });

    it('accepts onChange prop', async () => {
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="test-3"
            />,
            {wrapper},
        );

        // Component should mount without errors
        expect(document.body).toBeInTheDocument();
    });

    it('applies custom height', () => {
        render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={mockOnChange}
                onRun={mockOnRun}
                height="300px"
                editorKey="test-4"
            />,
            {wrapper},
        );

        // Height is passed to MonacoEditor component
        expect(screen.getByTestId('monaco-editor')).toBeInTheDocument();
    });

    it('applies custom options', () => {
        const customOptions = {fontSize: 16, lineNumbers: 'on' as const};

        render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={mockOnChange}
                onRun={mockOnRun}
                options={customOptions}
                editorKey="test-5"
            />,
            {wrapper},
        );

        expect(screen.getByTestId('monaco-editor')).toBeInTheDocument();
    });

    it('remounts when editorKey changes', () => {
        const {rerender} = render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="key-1"
            />,
            {wrapper},
        );

        rerender(
            <SqlEditorWrapper
                initialValue="SELECT 2"
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="key-2"
            />,
        );

        // Should render with new value after key change
        expect(screen.getByTestId('monaco-editor')).toHaveValue('SELECT 2');
    });

    it('uses default key when editorKey not provided', () => {
        render(
            <SqlEditorWrapper initialValue="SELECT 1" onChange={mockOnChange} onRun={mockOnRun} />,
            {wrapper},
        );

        expect(screen.getByTestId('monaco-editor')).toBeInTheDocument();
    });

    it('handles different SQL queries', () => {
        const queries = [
            'SELECT * FROM users',
            'INSERT INTO users VALUES (1)',
            "UPDATE users SET name = 'test'",
            'DELETE FROM users WHERE id = 1',
        ];

        queries.forEach((query, index) => {
            const {unmount} = render(
                <SqlEditorWrapper
                    initialValue={query}
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    editorKey={`query-${index}`}
                />,
                {wrapper},
            );

            expect(screen.getByTestId('monaco-editor')).toHaveValue(query);
            unmount();
        });
    });

    it('handles empty initial value', () => {
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="empty-test"
            />,
            {wrapper},
        );

        expect(screen.getByTestId('monaco-editor')).toHaveValue('');
    });

    it('handles undefined onChange gracefully', () => {
        const {container} = render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={undefined as unknown as (value: string) => void}
                onRun={mockOnRun}
                editorKey="undefined-test"
            />,
            {wrapper},
        );

        expect(container).toBeInTheDocument();
    });

    describe('font zoom shortcuts', () => {
        const zoomMatcher = (event: KeyboardEvent, id: string) =>
            event.ctrlKey &&
            !event.shiftKey &&
            ((id === 'editor_zoom_in' && event.key === '=') ||
                (id === 'editor_zoom_out' && event.key === '-') ||
                (id === 'editor_zoom_reset' && event.key === '0'));

        const pressKey = (fontSize: number | undefined, init: KeyboardEventInit) => {
            matchesShortcutMock.mockImplementation(zoomMatcher);
            settingsValue.settings = {...DEFAULT_SETTINGS, editorFontSize: fontSize};
            render(<SqlEditorWrapper initialValue="" onChange={mockOnChange} onRun={mockOnRun} />, {
                wrapper,
            });
            const {keyDownHandlers} = mountCapturedEditor();
            const event = {
                browserEvent: new KeyboardEvent('keydown', init),
                preventDefault: vi.fn(),
                stopPropagation: vi.fn(),
            };
            keyDownHandlers.forEach((handler) => handler(event));
            return event;
        };

        it.each([
            [14, {key: '=', ctrlKey: true}, 15],
            [14, {key: '+', ctrlKey: true, shiftKey: true}, 15],
            [14, {key: '-', ctrlKey: true}, 13],
            [18, {key: '0', ctrlKey: true}, 14],
        ])('changes the saved size from %i on %o', (size, init, expected) => {
            const event = pressKey(size, init);
            expect(event.preventDefault).toHaveBeenCalledOnce();
            expect(settingsValue.updateSetting).toHaveBeenCalledWith('editorFontSize', expected);
        });

        it('stops at the bounds without saving again', () => {
            const event = pressKey(20, {key: '=', ctrlKey: true});
            expect(event.preventDefault).toHaveBeenCalledOnce();
            expect(settingsValue.updateSetting).not.toHaveBeenCalled();
        });

        it('ignores the keys without the modifier', () => {
            const event = pressKey(14, {key: '='});
            expect(event.preventDefault).not.toHaveBeenCalled();
            expect(settingsValue.updateSetting).not.toHaveBeenCalled();
        });
    });

    it('opens the action palette before Monaco consumes its shortcut', () => {
        matchesShortcutMock.mockImplementation((_event, id) => id === 'command_palette_actions');
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="palette-shortcut"
            />,
            {wrapper},
        );
        const {keyDownHandlers, trigger} = mountCapturedEditor();
        const event = {
            browserEvent: new KeyboardEvent('keydown', {
                key: 'a',
                ctrlKey: true,
                shiftKey: true,
            }),
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        };

        keyDownHandlers[0](event);

        expect(event.preventDefault).toHaveBeenCalledOnce();
        expect(event.stopPropagation).toHaveBeenCalledOnce();
        expect(togglePaletteMock).toHaveBeenCalledWith('actions');
        expect(trigger).not.toHaveBeenCalled();
    });

    describe('Run statement and move to next shortcut', () => {
        const pressRunAndAdvance = (onRunStatementAndAdvance?: () => void) => {
            matchesShortcutMock.mockImplementation(
                (_event, id) => id === 'run_statement_and_advance',
            );
            render(
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    onRunStatementAndAdvance={onRunStatementAndAdvance}
                    editorKey="run-and-advance"
                />,
                {wrapper},
            );
            const {keyDownHandlers} = mountCapturedEditor();
            const event = {
                browserEvent: new KeyboardEvent('keydown', {
                    key: 'Enter',
                    shiftKey: true,
                    altKey: true,
                }),
                preventDefault: vi.fn(),
                stopPropagation: vi.fn(),
            };
            keyDownHandlers[0](event);
            return event;
        };

        it('calls the handler and keeps the key from Monaco', () => {
            const onRunStatementAndAdvance = vi.fn();
            const event = pressRunAndAdvance(onRunStatementAndAdvance);

            expect(onRunStatementAndAdvance).toHaveBeenCalledOnce();
            expect(event.preventDefault).toHaveBeenCalledOnce();
            expect(event.stopPropagation).toHaveBeenCalledOnce();
            expect(mockOnRun).not.toHaveBeenCalled();
        });

        it('leaves the key to Monaco in editors without the handler', () => {
            const event = pressRunAndAdvance();

            expect(event.preventDefault).not.toHaveBeenCalled();
            expect(event.stopPropagation).not.toHaveBeenCalled();
        });
    });

    describe('Bookmark shortcuts', () => {
        const pressBookmarkKey = (shortcutId: string, bookmarks: boolean, altGraph = false) => {
            matchesShortcutMock.mockImplementation((_event, id) => id === shortcutId);
            render(
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    bookmarks={bookmarks}
                    editorKey={`bookmarks-${shortcutId}`}
                />,
                {wrapper},
            );
            const {keyDownHandlers, trigger} = mountCapturedEditor();
            const browserEvent = new KeyboardEvent('keydown', {
                key: 'k',
                ctrlKey: true,
                altKey: true,
            });
            vi.spyOn(browserEvent, 'getModifierState').mockImplementation(
                (key) => altGraph && key === 'AltGraph',
            );
            const event = {
                browserEvent,
                preventDefault: vi.fn(),
                stopPropagation: vi.fn(),
            };
            keyDownHandlers[0](event);
            return {event, trigger};
        };

        it.each([
            ['toggle_bookmark', 'tabularis.toggleBookmark'],
            ['next_bookmark', 'tabularis.nextBookmark'],
            ['previous_bookmark', 'tabularis.previousBookmark'],
            ['clear_bookmarks', 'tabularis.clearBookmarks'],
        ])('runs the editor action for %s', (shortcutId, actionId) => {
            const {event, trigger} = pressBookmarkKey(shortcutId, true);

            expect(installSqlEditorBookmarksMock).toHaveBeenCalledOnce();
            expect(trigger).toHaveBeenCalledWith('keyboard', actionId, null);
            expect(event.preventDefault).toHaveBeenCalledOnce();
            expect(event.stopPropagation).toHaveBeenCalledOnce();
        });

        it('passes the shortcut tab id along and leaves AltGr characters alone', () => {
            const {event, trigger} = pressBookmarkKey('toggle_bookmark', true, true);

            expect(installSqlEditorBookmarksMock).toHaveBeenCalledWith(
                expect.anything(),
                expect.anything(),
                expect.objectContaining({toggle: expect.any(String)}),
                'bookmarks-toggle_bookmark',
            );
            expect(trigger).not.toHaveBeenCalled();
            expect(event.preventDefault).not.toHaveBeenCalled();
        });

        it('leaves the keys to Monaco in editors without bookmarks', () => {
            const {event, trigger} = pressBookmarkKey('toggle_bookmark', false);

            expect(installSqlEditorBookmarksMock).not.toHaveBeenCalled();
            expect(trigger).not.toHaveBeenCalled();
            expect(event.preventDefault).not.toHaveBeenCalled();
        });
    });

    it('leaves the unified palette shortcut available to Monaco chords', () => {
        matchesShortcutMock.mockImplementation((_event, id) => id === 'command_palette');
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="unified-palette-shortcut"
            />,
            {wrapper},
        );
        const {keyDownHandlers, trigger} = mountCapturedEditor();
        const event = {
            browserEvent: new KeyboardEvent('keydown', {
                key: 'k',
                ctrlKey: true,
            }),
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        };

        keyDownHandlers[0](event);

        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.stopPropagation).not.toHaveBeenCalled();
        expect(togglePaletteMock).not.toHaveBeenCalled();
        expect(trigger).not.toHaveBeenCalled();
    });

    it('does not intercept composing editor key events as palette shortcuts', () => {
        matchesShortcutMock.mockImplementation((_event, id) => id === 'command_palette_actions');
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="palette-composition"
            />,
            {wrapper},
        );
        const {keyDownHandlers} = mountCapturedEditor();
        const event = {
            browserEvent: new KeyboardEvent('keydown', {
                key: 'a',
                ctrlKey: true,
                shiftKey: true,
                isComposing: true,
            }),
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        };

        keyDownHandlers[0](event);

        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.stopPropagation).not.toHaveBeenCalled();
        expect(togglePaletteMock).not.toHaveBeenCalled();
    });

    it('renders without a command palette provider and leaves its shortcut to Monaco', () => {
        matchesShortcutMock.mockImplementation((_event, id) => id === 'command_palette_actions');
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="standalone-editor"
            />,
            {wrapper: standaloneWrapper},
        );
        const {keyDownHandlers} = mountCapturedEditor();
        const event = {
            browserEvent: new KeyboardEvent('keydown', {
                key: 'a',
                ctrlKey: true,
                shiftKey: true,
            }),
            preventDefault: vi.fn(),
            stopPropagation: vi.fn(),
        };

        keyDownHandlers[0](event);

        expect(event.preventDefault).not.toHaveBeenCalled();
        expect(event.stopPropagation).not.toHaveBeenCalled();
        expect(togglePaletteMock).not.toHaveBeenCalled();
    });

    it('keeps toggle block comment available on Shift+Alt+A on Linux', () => {
        const platformSpy = vi
            .spyOn(window.navigator, 'platform', 'get')
            .mockReturnValue('Linux x86_64');
        render(
            <SqlEditorWrapper
                initialValue=""
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="linux-block-comment"
            />,
            {wrapper},
        );
        const {addCommand, trigger} = mountCapturedEditor();
        platformSpy.mockRestore();
        const linuxBlockCommentBinding = 2 | 4 | 256;
        const bindingCall = addCommand.mock.calls.find(
            ([keybinding]) => keybinding === linuxBlockCommentBinding,
        );

        expect(bindingCall).toBeDefined();
        const runBlockComment = bindingCall?.[1] as (() => void) | undefined;
        runBlockComment?.();
        expect(trigger).toHaveBeenCalledWith('keyboard', 'editor.action.blockComment', {});
    });

    describe('vim mode', () => {
        const flushAsyncWork = async () => {
            await act(async () => {
                await Promise.resolve();
                await Promise.resolve();
            });
        };

        const renderWithVim = (editorVimMode: boolean | undefined, key: string) => {
            const ctx = {
                settings: {...DEFAULT_SETTINGS, editorVimMode},
                updateSetting: vi.fn(),
                updateSettings: vi.fn(),
                isLoading: false,
                isLanguageReady: true,
                isLanguageSettled: true,
            };
            const localWrapper = ({children}: {children: ReactNode}) => (
                <SettingsContext.Provider value={ctx}>
                    <CommandPaletteDispatchContext.Provider
                        value={{
                            openPalette: vi.fn(),
                            closePalette: closePaletteMock,
                            togglePalette: togglePaletteMock,
                        }}
                    >
                        {children}
                    </CommandPaletteDispatchContext.Provider>
                </SettingsContext.Provider>
            );
            return render(
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    editorKey={key}
                />,
                {wrapper: localWrapper},
            );
        };

        it('renders the status line and initializes monaco-vim only when the setting is on', async () => {
            const {rerender} = renderWithVim(true, 'vim-on');
            expect(screen.getByTestId('vim-status-line')).toBeInTheDocument();

            const {keyDownHandlers} = mountCapturedEditor();
            await flushAsyncWork();
            expect(initVimModeMock).toHaveBeenCalledOnce();
            expect(initVimModeMock).toHaveBeenCalledWith(
                expect.anything(),
                screen.getByTestId('vim-status-line'),
            );
            // Bypass listener (palette/suggestions handler registered first).
            expect(keyDownHandlers).toHaveLength(2);

            rerender(
                <SettingsContext.Provider
                    value={{
                        settings: {...DEFAULT_SETTINGS, editorVimMode: false},
                        updateSetting: vi.fn(),
                        updateSettings: vi.fn(),
                        isLoading: false,
                        isLanguageReady: true,
                        isLanguageSettled: true,
                    }}
                >
                    <SqlEditorWrapper
                        initialValue=""
                        onChange={mockOnChange}
                        onRun={mockOnRun}
                        editorKey="vim-on"
                    />
                </SettingsContext.Provider>,
            );
            expect(screen.queryByTestId('vim-status-line')).not.toBeInTheDocument();
        });

        it('stays off and does not initialize monaco-vim by default', async () => {
            renderWithVim(undefined, 'vim-default-off');
            expect(screen.queryByTestId('vim-status-line')).not.toBeInTheDocument();

            const {keyDownHandlers} = mountCapturedEditor();
            await flushAsyncWork();
            expect(initVimModeMock).not.toHaveBeenCalled();
            // Only the pre-existing palette/suggestions keydown handler.
            expect(keyDownHandlers).toHaveLength(1);
        });

        it('lets run shortcuts through: default-prevents them for vim without stopping propagation', async () => {
            matchesShortcutMock.mockImplementation(
                (event, id) =>
                    (id === 'run_query_editor' || id === 'run_all_editor') &&
                    event.ctrlKey &&
                    event.key === 'Enter',
            );
            renderWithVim(true, 'vim-run-shortcut');
            const {keyDownHandlers} = mountCapturedEditor();
            await flushAsyncWork();
            const bypassHandler = keyDownHandlers[1];

            const runEvent = {
                browserEvent: new KeyboardEvent('keydown', {key: 'Enter', ctrlKey: true}),
                preventDefault: vi.fn(),
                stopPropagation: vi.fn(),
            };
            bypassHandler(runEvent);

            // preventDefault makes monaco-vim skip the event; propagation must
            // continue so Monaco's container-level dispatch still runs the
            // editor action that executes the query.
            expect(runEvent.preventDefault).toHaveBeenCalledOnce();
            expect(runEvent.stopPropagation).not.toHaveBeenCalled();

            // Regular vim keys are not reserved for Tabularis.
            const jEvent = {
                browserEvent: new KeyboardEvent('keydown', {key: 'j'}),
                preventDefault: vi.fn(),
                stopPropagation: vi.fn(),
            };
            bypassHandler(jEvent);
            expect(jEvent.preventDefault).not.toHaveBeenCalled();
        });
    });

    describe('acceptSuggestionOnEnter mapping', () => {
        const renderWith = (editorAcceptSuggestionOnEnter: boolean | undefined, key: string) => {
            const ctx = {
                settings: {...DEFAULT_SETTINGS, editorAcceptSuggestionOnEnter},
                updateSetting: vi.fn(),
                updateSettings: vi.fn(),
                isLoading: false,
                isLanguageReady: true,
                isLanguageSettled: true,
            };
            const localWrapper = ({children}: {children: ReactNode}) => (
                <SettingsContext.Provider value={ctx}>
                    <CommandPaletteDispatchContext.Provider
                        value={{
                            openPalette: vi.fn(),
                            closePalette: closePaletteMock,
                            togglePalette: togglePaletteMock,
                        }}
                    >
                        {children}
                    </CommandPaletteDispatchContext.Provider>
                </SettingsContext.Provider>
            );
            return render(
                <SqlEditorWrapper
                    initialValue=""
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                    editorKey={key}
                />,
                {wrapper: localWrapper},
            );
        };

        it('passes "off" to Monaco when the setting is false', () => {
            renderWith(false, 'accept-off');
            expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
                'data-accept-suggestion-on-enter',
                'off',
            );
        });

        it('passes "smart" to Monaco when the setting is true', () => {
            renderWith(true, 'accept-on');
            expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
                'data-accept-suggestion-on-enter',
                'smart',
            );
        });

        it('defaults to "smart" when the setting is undefined', () => {
            renderWith(undefined, 'accept-undefined');
            expect(screen.getByTestId('monaco-editor')).toHaveAttribute(
                'data-accept-suggestion-on-enter',
                'smart',
            );
        });
    });
});

describe('SqlEditorWrapper debounced value sync', () => {
    const mockOnChange = vi.fn();
    const mockOnRun = vi.fn();

    const mountValueEditor = (initial: string) => {
        let value = initial;
        const editor = {
            addAction: vi.fn(),
            onDidDispose: vi.fn(),
            addCommand: vi.fn(),
            dispose: vi.fn(),
            getContribution: vi.fn(() => null),
            onDidDispose: vi.fn(),
            getModel: vi.fn(() => null),
            onKeyDown: vi.fn(),
            trigger: vi.fn(),
            getValue: vi.fn(() => value),
            setValue: vi.fn((next: string) => {
                value = next;
            }),
            getPosition: vi.fn(() => ({lineNumber: 1, column: 2})),
            setPosition: vi.fn(),
            getSelections: vi.fn(() => []),
            setSelections: vi.fn(),
        };
        monacoRenderState.onMount?.(editor, {
            KeyMod: {CtrlCmd: 1, Shift: 2, Alt: 4},
            languages: {registerRenameProvider: vi.fn(() => ({dispose: vi.fn()}))},
            KeyCode: {KeyX: 8, KeyC: 16, KeyV: 32, Enter: 64, KeyF: 128, KeyA: 256},
        });
        // Simulates the user typing: Monaco already holds the new text when it
        // notifies onChange.
        const type = (next: string) => {
            value = next;
            fireEvent.change(screen.getByTestId('monaco-editor'), {target: {value: next}});
        };
        return {editor, type};
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        monacoRenderState.onMount = undefined;
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    const renderEditor = (initialValue: string) =>
        render(
            <SqlEditorWrapper
                initialValue={initialValue}
                onChange={mockOnChange}
                onRun={mockOnRun}
            />,
            {wrapper: standaloneWrapper},
        );

    it('does not overwrite keystrokes typed while a debounced change is echoed back', () => {
        const {rerender} = renderEditor('');
        const {editor, type} = mountValueEditor('');

        type('x');
        act(() => {
            vi.advanceTimersByTime(300);
        });
        expect(mockOnChange).toHaveBeenCalledWith('x');

        // The consumer re-renders with "x" only after the user already typed "y".
        type('xy');
        rerender(<SqlEditorWrapper initialValue="x" onChange={mockOnChange} onRun={mockOnRun} />);

        expect(editor.setValue).not.toHaveBeenCalled();
        expect(editor.getValue()).toBe('xy');

        act(() => {
            vi.advanceTimersByTime(300);
        });
        expect(mockOnChange).toHaveBeenLastCalledWith('xy');
        rerender(<SqlEditorWrapper initialValue="xy" onChange={mockOnChange} onRun={mockOnRun} />);
        expect(editor.setValue).not.toHaveBeenCalled();
    });

    it('applies an external initialValue change and restores the cursor', () => {
        const {rerender} = renderEditor('');
        const {editor, type} = mountValueEditor('');

        type('x');
        act(() => {
            vi.advanceTimersByTime(300);
        });

        rerender(
            <SqlEditorWrapper initialValue="SELECT 1" onChange={mockOnChange} onRun={mockOnRun} />,
        );

        expect(editor.setValue).toHaveBeenCalledWith('SELECT 1');
        expect(editor.setPosition).toHaveBeenCalledWith({lineNumber: 1, column: 2});
    });

    it('lets an external change win over a pending debounced flush', () => {
        const {rerender} = renderEditor('');
        const {editor, type} = mountValueEditor('');

        type('ab');
        rerender(
            <SqlEditorWrapper initialValue="SELECT 1" onChange={mockOnChange} onRun={mockOnRun} />,
        );
        expect(editor.setValue).toHaveBeenCalledWith('SELECT 1');

        act(() => {
            vi.advanceTimersByTime(300);
        });
        expect(mockOnChange).not.toHaveBeenCalledWith('ab');
    });

    describe('flushPendingEditorChanges', () => {
        it('hands a held-back change to onChange at once, and only once', () => {
            const {rerender} = renderEditor('');
            const {editor, type} = mountValueEditor('');

            type('SELECT 1');
            expect(mockOnChange).not.toHaveBeenCalled();
            act(() => flushPendingEditorChanges());
            expect(mockOnChange).toHaveBeenCalledTimes(1);
            expect(mockOnChange).toHaveBeenLastCalledWith('SELECT 1');

            act(() => {
                vi.advanceTimersByTime(300);
            });
            expect(mockOnChange).toHaveBeenCalledTimes(1);

            // The echo of the flushed value is recognized, not written back.
            rerender(
                <SqlEditorWrapper
                    initialValue="SELECT 1"
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                />,
            );
            expect(editor.setValue).not.toHaveBeenCalled();
        });

        it('hands over the latest text when several keystrokes are held back', () => {
            renderEditor('');
            const {type} = mountValueEditor('');

            type('S');
            type('SE');
            type('SEL');
            act(() => flushPendingEditorChanges());

            expect(mockOnChange).toHaveBeenCalledTimes(1);
            expect(mockOnChange).toHaveBeenLastCalledWith('SEL');
        });

        it('does nothing when no change is held back', () => {
            renderEditor('');
            const {type} = mountValueEditor('');

            act(() => flushPendingEditorChanges());
            expect(mockOnChange).not.toHaveBeenCalled();

            type('x');
            act(() => {
                vi.advanceTimersByTime(300);
            });
            act(() => flushPendingEditorChanges());
            expect(mockOnChange).toHaveBeenCalledTimes(1);
        });

        it('does not resend an edit an external change replaced', () => {
            const {rerender} = renderEditor('');
            const {type} = mountValueEditor('');

            type('ab');
            rerender(
                <SqlEditorWrapper
                    initialValue="SELECT 1"
                    onChange={mockOnChange}
                    onRun={mockOnRun}
                />,
            );
            act(() => flushPendingEditorChanges());

            expect(mockOnChange).not.toHaveBeenCalled();
        });

        it('stops flushing once the editor is unmounted', () => {
            const {unmount} = renderEditor('');
            const {type} = mountValueEditor('');

            type('x');
            unmount();
            flushPendingEditorChanges();

            expect(mockOnChange).not.toHaveBeenCalled();
        });
    });
});

describe('SqlEditorWrapper cursor status (#1396)', () => {
    const mockOnChange = vi.fn();
    const mockOnRun = vi.fn();

    interface PositionLike {
        lineNumber: number;
        column: number;
    }
    type Listener = () => void;

    /** Positions to UTF-16 offsets the way a Monaco model does. */
    const offsetIn = (text: string, {lineNumber, column}: PositionLike) => {
        const lines = text.split('\n');
        let offset = 0;
        for (let i = 0; i < lineNumber - 1; i++) offset += lines[i].length + 1;
        return offset + column - 1;
    };

    /** Mounts an editor mock whose selection, content and model events can be fired. */
    const mountStatusEditor = (text: string) => {
        const listeners = {
            selection: [] as Listener[],
            content: [] as Listener[],
            model: [] as Listener[],
        };
        const disposed: string[] = [];
        let value = text;
        let position: PositionLike | null = {lineNumber: 1, column: 1};
        let ranges: Array<[PositionLike, PositionLike]> = [];
        const model = {
            getValue: () => value,
            getVersionId: () => 1,
            getOffsetAt: (at: PositionLike) => offsetIn(value, at),
        };
        const subscribe = (bucket: Listener[], name: string) =>
            vi.fn((listener: Listener) => {
                bucket.push(listener);
                return {dispose: () => disposed.push(name)};
            });
        const editor = {
            addAction: vi.fn(),
            onDidDispose: vi.fn(),
            addCommand: vi.fn(),
            dispose: vi.fn(),
            getContribution: vi.fn(() => null),
            onDidDispose: vi.fn(),
            getModel: () => model,
            getPosition: () => position,
            getSelections: () =>
                ranges.map(([start, end]) => ({
                    isEmpty: () =>
                        start.lineNumber === end.lineNumber && start.column === end.column,
                    getStartPosition: () => start,
                    getEndPosition: () => end,
                })),
            getSelection: () => null,
            createDecorationsCollection: vi.fn(() => ({clear: vi.fn(), set: vi.fn()})),
            onDidChangeCursorSelection: subscribe(listeners.selection, 'selection'),
            onDidChangeModelContent: subscribe(listeners.content, 'content'),
            onDidChangeModel: subscribe(listeners.model, 'model'),
            onKeyDown: vi.fn(),
            trigger: vi.fn(),
        };
        const monaco = {
            KeyMod: {CtrlCmd: 1, Shift: 2, Alt: 4},
            languages: {registerRenameProvider: vi.fn(() => ({dispose: vi.fn()}))},
            KeyCode: {KeyX: 8, KeyC: 16, KeyV: 32, Enter: 64, KeyF: 128, KeyA: 256},
        };
        act(() => {
            act(() => {
                monacoRenderState.onMount?.(editor, monaco);
            });
        });
        const fire = (bucket: Listener[]) => {
            act(() => {
                bucket.forEach((listener) => listener());
            });
        };
        return {
            editor,
            disposed,
            select: (next: Array<[PositionLike, PositionLike]>, cursor: PositionLike) => {
                ranges = next;
                position = cursor;
                fire(listeners.selection);
            },
            replaceModel: (nextText: string, cursor: PositionLike) => {
                value = nextText;
                ranges = [];
                position = cursor;
                fire(listeners.model);
            },
            edit: (nextText: string, cursor: PositionLike) => {
                value = nextText;
                position = cursor;
                fire(listeners.content);
            },
        };
    };

    const at = (lineNumber: number, column: number): PositionLike => ({lineNumber, column});
    const statusOf = (element: HTMLElement) => ({
        line: element.getAttribute('data-line'),
        column: element.getAttribute('data-column'),
        selections: element.getAttribute('data-selections'),
        selected: element.getAttribute('data-selected'),
    });

    beforeEach(() => {
        vi.clearAllMocks();
        monacoRenderState.onMount = undefined;
        matchesShortcutMock.mockReturnValue(false);
        settingsValue.settings = DEFAULT_SETTINGS;
    });

    it('is off by default and subscribes to nothing extra', () => {
        render(
            <SqlEditorWrapper initialValue="SELECT 1" onChange={mockOnChange} onRun={mockOnRun} />,
            {
                wrapper,
            },
        );
        const {editor} = mountStatusEditor('SELECT 1');

        expect(screen.queryByRole('status')).toBeNull();
        expect(editor.onDidChangeModel).not.toHaveBeenCalled();
    });

    it('follows the cursor, multiline and multiple selections, and a cleared selection', () => {
        const text = "SELECT 1;\nSELECT '😀';\nSELECT 3;";
        render(
            <SqlEditorWrapper
                initialValue={text}
                onChange={mockOnChange}
                onRun={mockOnRun}
                cursorStatus
            />,
            {wrapper},
        );
        const {select} = mountStatusEditor(text);

        const status = screen.getByRole('status', {name: 'editor.cursorStatusLabel'});
        expect(statusOf(status)).toEqual({line: '1', column: '1', selections: '0', selected: '0'});
        expect(status).toHaveTextContent(/^editor\.cursorPosition$/);

        // A multiline selection through the emoji: 13 UTF-16 code units, where
        // '😀' counts as two (it would be four bytes).
        select([[at(1, 8), at(2, 11)]], at(2, 11));
        expect(statusOf(status)).toEqual({
            line: '2',
            column: '11',
            selections: '1',
            selected: '13',
        });
        expect(status).toHaveTextContent('editor.cursorSelection');

        // Two column-mode selections plus a plain cursor, which does not count.
        select(
            [
                [at(1, 1), at(1, 7)],
                [at(3, 1), at(3, 7)],
                [at(2, 3), at(2, 3)],
            ],
            at(3, 7),
        );
        expect(statusOf(status)).toEqual({line: '3', column: '7', selections: '2', selected: '12'});
        expect(status).toHaveTextContent('editor.cursorSelections');

        // Clearing the selection leaves the position only.
        select([[at(2, 4), at(2, 4)]], at(2, 4));
        expect(statusOf(status)).toEqual({line: '2', column: '4', selections: '0', selected: '0'});
        expect(status).toHaveTextContent(/^editor\.cursorPosition$/);
    });

    it('recomputes on content changes and when the editor switches models', () => {
        render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={mockOnChange}
                onRun={mockOnRun}
                cursorStatus
            />,
            {wrapper},
        );
        const {select, edit, replaceModel} = mountStatusEditor('SELECT 1');
        const status = screen.getByRole('status');

        select([[at(1, 1), at(1, 9)]], at(1, 9));
        expect(statusOf(status)).toEqual({line: '1', column: '9', selections: '1', selected: '8'});

        // Typing over the selection: the content event carries the new state.
        edit('SELECT 1\nSELECT 2', at(2, 9));
        expect(statusOf(status).line).toBe('2');

        // A new model attached to the same editor: the old selection is gone
        // and the position belongs to the new model.
        replaceModel('-- fresh', at(1, 3));
        expect(statusOf(status)).toEqual({line: '1', column: '3', selections: '0', selected: '0'});
    });

    it('keeps the status of each editor separate', () => {
        const text = 'SELECT 1';
        render(
            <SqlEditorWrapper
                initialValue={text}
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="first"
                cursorStatus
            />,
            {wrapper},
        );
        const first = mountStatusEditor(text);
        first.select([[at(1, 1), at(1, 7)]], at(1, 7));

        render(
            <SqlEditorWrapper
                initialValue={text}
                onChange={mockOnChange}
                onRun={mockOnRun}
                editorKey="second"
                cursorStatus
            />,
            {wrapper},
        );
        const second = mountStatusEditor(text);
        second.select([], at(1, 3));

        const [firstStatus, secondStatus] = screen.getAllByRole('status');
        expect(statusOf(firstStatus)).toEqual({
            line: '1',
            column: '7',
            selections: '1',
            selected: '6',
        });
        expect(statusOf(secondStatus)).toEqual({
            line: '1',
            column: '3',
            selections: '0',
            selected: '0',
        });
    });

    it('disposes its listeners on unmount', () => {
        const {unmount} = render(
            <SqlEditorWrapper
                initialValue="SELECT 1"
                onChange={mockOnChange}
                onRun={mockOnRun}
                cursorStatus
            />,
            {wrapper},
        );
        const {disposed, editor} = mountStatusEditor('SELECT 1');
        expect(disposed).toEqual([]);

        unmount();

        expect(disposed.sort()).toEqual(['content', 'model', 'selection']);
        expect(editor.dispose).toHaveBeenCalledOnce();
    });
});

describe('SqlEditorWrapper statement outline (#1867)', () => {
    const SCRIPT = 'SELECT 1;\n\nALTER TABLE invoices ADD paid_at int;\nSELECT 1;';
    const lineStarts = (text: string) => {
        const starts = [0];
        for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
        return starts;
    };

    const mountOutlineEditor = (text: string) => {
        let value = text;
        let version = 1;
        let caret = {lineNumber: 1, column: 1};
        const listeners = {content: [] as Array<() => void>};
        const keyDownHandlers: Array<(event: unknown) => void> = [];
        const model = {
            getValue: () => value,
            getVersionId: () => version,
            getOffsetAt: ({lineNumber, column}: {lineNumber: number; column: number}) =>
                lineStarts(value)[lineNumber - 1] + column - 1,
            getPositionAt: (offset: number) => {
                const starts = lineStarts(value);
                const index = starts.filter((start) => start <= offset).length - 1;
                return {lineNumber: index + 1, column: offset - starts[index] + 1};
            },
        };
        const editor = {
            addAction: vi.fn(),
            onDidDispose: vi.fn(),
            addCommand: vi.fn(),
            dispose: vi.fn(),
            focus: vi.fn(),
            getContribution: vi.fn(() => null),
            onDidDispose: vi.fn(),
            getModel: () => model,
            getPosition: () => caret,
            getSelection: () => null,
            getSelections: () => [],
            createDecorationsCollection: vi.fn(() => ({clear: vi.fn(), set: vi.fn()})),
            onDidChangeCursorSelection: vi.fn(() => ({dispose: vi.fn()})),
            onDidChangeModelContent: vi.fn((listener: () => void) => {
                listeners.content.push(listener);
                return {dispose: vi.fn()};
            }),
            onDidChangeModel: vi.fn(() => ({dispose: vi.fn()})),
            onKeyDown: vi.fn((handler: (event: unknown) => void) => {
                keyDownHandlers.push(handler);
                return {dispose: vi.fn()};
            }),
            setPosition: vi.fn(),
            revealPositionInCenterIfOutsideViewport: vi.fn(),
            trigger: vi.fn(),
        };
        const monaco = {
            KeyMod: {CtrlCmd: 1, Shift: 2, Alt: 4},
            languages: {registerRenameProvider: vi.fn(() => ({dispose: vi.fn()}))},
            KeyCode: {KeyX: 8, KeyC: 16, KeyV: 32, Enter: 64, KeyF: 128, KeyA: 256},
            // Used by the current-statement highlight once a dialect is set.
            Range: vi.fn(),
        };
        act(() => {
            monacoRenderState.onMount?.(editor, monaco);
        });
        const pressShortcut = () => {
            matchesShortcutMock.mockImplementation(
                (_event: unknown, id: string) => id === 'toggle_statement_outline',
            );
            act(() => {
                keyDownHandlers.forEach((handler) =>
                    handler({
                        browserEvent: {},
                        preventDefault: vi.fn(),
                        stopPropagation: vi.fn(),
                    }),
                );
            });
        };
        return {
            editor,
            pressShortcut,
            edit: (next: string) => {
                value = next;
                version += 1;
                act(() => listeners.content.forEach((listener) => listener()));
            },
            moveCaret: (lineNumber: number, column: number) => {
                caret = {lineNumber, column};
            },
        };
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.useRealTimers();
        monacoRenderState.onMount = undefined;
        matchesShortcutMock.mockReturnValue(false);
        settingsValue.settings = DEFAULT_SETTINGS;
    });

    it('is left out unless the editor opts in', () => {
        render(<SqlEditorWrapper initialValue={SCRIPT} onChange={vi.fn()} onRun={vi.fn()} />, {
            wrapper,
        });
        const {editor, pressShortcut} = mountOutlineEditor(SCRIPT);
        pressShortcut();

        expect(screen.queryByRole('region', {name: 'editor.statementOutline.title'})).toBeNull();
        expect(editor.addAction).not.toHaveBeenCalledWith(
            expect.objectContaining({id: 'tabularis.toggleStatementOutline'}),
        );
    });

    it('opens on the shortcut, jumps to a statement without running it, and closes', () => {
        const onRun = vi.fn();
        const onRunStatement = vi.fn();
        render(
            <SqlEditorWrapper
                initialValue={SCRIPT}
                onChange={vi.fn()}
                onRun={onRun}
                onRunStatement={onRunStatement}
                statementOutline
            />,
            {wrapper},
        );
        const {editor, pressShortcut} = mountOutlineEditor(SCRIPT);
        expect(editor.addAction).toHaveBeenCalledWith(
            expect.objectContaining({id: 'tabularis.toggleStatementOutline'}),
        );

        pressShortcut();
        const options = screen.getAllByRole('option');
        expect(options).toHaveLength(3);

        fireEvent.click(options[1]);
        // "ALTER" starts line 3, column 1.
        expect(editor.setPosition).toHaveBeenCalledWith({lineNumber: 3, column: 1});
        expect(editor.revealPositionInCenterIfOutsideViewport).toHaveBeenCalled();
        expect(editor.focus).toHaveBeenCalled();
        expect(onRun).not.toHaveBeenCalled();
        expect(onRunStatement).not.toHaveBeenCalled();

        pressShortcut();
        expect(screen.queryByRole('option')).toBeNull();
    });

    it('rebuilds after an edit and never applies an offset from before it', async () => {
        render(
            <SqlEditorWrapper
                initialValue={SCRIPT}
                onChange={vi.fn()}
                onRun={vi.fn()}
                statementOutline
            />,
            {wrapper},
        );
        const {editor, pressShortcut, edit} = mountOutlineEditor(SCRIPT);
        pressShortcut();
        const stale = screen.getAllByRole('option')[1];

        // A line is added above, before the list has been rebuilt.
        edit(`SELECT 0;\n${SCRIPT}`);
        fireEvent.click(stale);
        // The ALTER statement now starts on line 4, not line 3.
        expect(editor.setPosition).toHaveBeenCalledWith({lineNumber: 4, column: 1});

        // And the debounced rebuild lists the new statement too.
        await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(4));
    });

    it('rebuilds the open list when the dialect changes without an edit', async () => {
        const script = 'SELECT 1; SELECT 2;';
        const props = {
            initialValue: script,
            onChange: vi.fn(),
            onRun: vi.fn(),
            statementOutline: true,
        };
        const {rerender} = render(<SqlEditorWrapper {...props} dialect="postgres" />, {wrapper});
        const {editor, pressShortcut} = mountOutlineEditor(script);
        pressShortcut();
        const stale = screen.getAllByRole('option')[1];
        expect(screen.getAllByRole('option')).toHaveLength(2);

        // MSSQL does not split on the semicolon, so the same text is one statement.
        rerender(<SqlEditorWrapper {...props} dialect="mssql" />);
        // A pick from the old list, before the rebuild, never jumps to an old boundary.
        fireEvent.click(stale);
        expect(editor.setPosition).not.toHaveBeenCalled();
        await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
    });

    it('does not guess between repeated statements after an edit: it refreshes the list instead', () => {
        const script = 'SELECT 1;\nSELECT 2;\nSELECT 1;';
        render(
            <SqlEditorWrapper
                initialValue={script}
                onChange={vi.fn()}
                onRun={vi.fn()}
                statementOutline
            />,
            {wrapper},
        );
        const {editor, pressShortcut, edit} = mountOutlineEditor(script);
        pressShortcut();
        // The second SELECT 1, on line 3.
        const stale = screen.getAllByRole('option')[2];

        // Two statements are added above, before the list has been rebuilt.
        edit(`SELECT 3;\nSELECT 4;\n${script}`);
        fireEvent.click(stale);

        // The pick is ambiguous now: the caret stays, and the fresh list is shown.
        expect(editor.setPosition).not.toHaveBeenCalled();
        expect(screen.getAllByRole('option')).toHaveLength(5);
    });

    it('matches a stale pick by its full text, not by its one-line preview', () => {
        const script = "SELECT 'a b';\nSELECT 2;";
        render(
            <SqlEditorWrapper
                initialValue={script}
                onChange={vi.fn()}
                onRun={vi.fn()}
                statementOutline
            />,
            {wrapper},
        );
        const {editor, pressShortcut, edit} = mountOutlineEditor(script);
        pressShortcut();
        const stale = screen.getAllByRole('option')[0];

        // Its literal changes; the new one shows the same preview, but is another statement.
        edit("SELECT 2;\nSELECT 'a  b';");
        fireEvent.click(stale);

        expect(editor.setPosition).not.toHaveBeenCalled();
        expect(screen.getAllByRole('option')).toHaveLength(2);
    });
});

describe('SqlEditorWrapper statement outline when the editor stops being active (#1867)', () => {
    it('closes the panel when statementOutline turns off', () => {
        matchesShortcutMock.mockReturnValue(false);
        monacoRenderState.onMount = undefined;
        const props = {initialValue: 'SELECT 1;', onChange: vi.fn(), onRun: vi.fn()};
        const {rerender} = render(<SqlEditorWrapper {...props} statementOutline />, {wrapper});
        const keyDownHandlers: Array<(event: unknown) => void> = [];
        const model = {
            getValue: () => 'SELECT 1;',
            getVersionId: () => 1,
            getOffsetAt: () => 0,
            getPositionAt: () => ({lineNumber: 1, column: 1}),
        };
        const editor = {
            addAction: vi.fn(),
            onDidDispose: vi.fn(),
            addCommand: vi.fn(),
            dispose: vi.fn(),
            focus: vi.fn(),
            getContribution: vi.fn(() => null),
            onDidDispose: vi.fn(),
            getModel: () => model,
            getPosition: () => ({lineNumber: 1, column: 1}),
            getSelection: () => null,
            getSelections: () => [],
            createDecorationsCollection: vi.fn(() => ({clear: vi.fn(), set: vi.fn()})),
            onDidChangeCursorSelection: vi.fn(() => ({dispose: vi.fn()})),
            onDidChangeModelContent: vi.fn(() => ({dispose: vi.fn()})),
            onDidChangeModel: vi.fn(() => ({dispose: vi.fn()})),
            onKeyDown: vi.fn((handler: (event: unknown) => void) => {
                keyDownHandlers.push(handler);
                return {dispose: vi.fn()};
            }),
            trigger: vi.fn(),
        };
        const monaco = {
            KeyMod: {CtrlCmd: 1, Shift: 2, Alt: 4},
            languages: {registerRenameProvider: vi.fn(() => ({dispose: vi.fn()}))},
            KeyCode: {KeyX: 8, KeyC: 16, KeyV: 32, Enter: 64, KeyF: 128, KeyA: 256},
        };
        act(() => {
            monacoRenderState.onMount?.(editor, monaco);
        });
        matchesShortcutMock.mockImplementation(
            (_event: unknown, id: string) => id === 'toggle_statement_outline',
        );
        act(() => {
            keyDownHandlers.forEach((handler) =>
                handler({browserEvent: {}, preventDefault: vi.fn(), stopPropagation: vi.fn()}),
            );
        });
        expect(screen.getAllByRole('option')).toHaveLength(1);

        rerender(<SqlEditorWrapper {...props} statementOutline={false} />);
        expect(screen.queryByRole('option')).toBeNull();
    });
});

describe('SqlEditorWrapper Format SQL with AppSettings and formatMetadata', () => {
    it('expands SELECT * using formatMetadata capabilities and AppSettings post-actions without diagnostics', async () => {
        monacoRenderState.onMount = undefined;
        const sql = 'SELECT * FROM users';
        let currentValue = sql;
        const executeEdits = vi.fn((_source: string, edits: Array<{text: string}>) => {
            currentValue = edits[0]?.text ?? currentValue;
        });
        const resolveRelation = vi.fn(async () => ({
            status: 'found' as const,
            columns: ['id', 'First Name', 'order'],
        }));
        const customPluginCaps = {
            schemas: true,
            views: true,
            routines: true,
            file_based: false,
            folder_based: false,
            identifier_quote: '[',
            alter_primary_key: false,
            sql_dialect: 'generic' as const,
        };
        const settingsProvider = ({children}: {children: ReactNode}) => (
            <SettingsContext.Provider
                value={{
                    settings: {
                        ...DEFAULT_SETTINGS,
                        formatterPreset: 'tabularis-default',
                        formatterExpandStar: true,
                        formatterInsertSemicolons: true,
                    },
                    updateSetting: vi.fn(),
                    updateSettings: vi.fn(),
                    isLoading: false,
                    isLanguageReady: true,
                    isLanguageSettled: true,
                }}
            >
                <CommandPaletteDispatchContext.Provider
                    value={{toggle: togglePaletteMock, close: closePaletteMock}}
                >
                    {children}
                </CommandPaletteDispatchContext.Provider>
            </SettingsContext.Provider>
        );
        render(
            <SqlEditorWrapper
                initialValue={sql}
                dialect="generic"
                formatMetadata={{
                    contextKey: 'conn-1:main',
                    capabilities: customPluginCaps,
                    resolveRelation,
                }}
                onChange={vi.fn()}
                onRun={vi.fn()}
            />,
            {wrapper: settingsProvider},
        );
        const addAction = vi.fn();
        const model = {
            getValue: () => currentValue,
            getVersionId: () => 1,
            getLineCount: () => currentValue.split('\n').length,
            getFullModelRange: () => ({
                startLineNumber: 1,
                startColumn: 1,
                endLineNumber: 1,
                endColumn: currentValue.length + 1,
            }),
            getOffsetAt: () => 0,
            getPositionAt: () => ({lineNumber: 1, column: 1}),
            isDisposed: () => false,
        };
        const editor = {
            addAction,
            onDidDispose: vi.fn(),
            addCommand: vi.fn(),
            dispose: vi.fn(),
            focus: vi.fn(),
            executeEdits,
            pushUndoStop: vi.fn(),
            getContribution: vi.fn(() => null),
            onDidDispose: vi.fn(),
            getModel: () => model,
            getPosition: () => ({lineNumber: 1, column: 1}),
            setPosition: vi.fn(),
            getSelection: () => ({isEmpty: () => true}),
            getSelections: () => [],
            createDecorationsCollection: vi.fn(() => ({clear: vi.fn(), set: vi.fn()})),
            onDidChangeCursorSelection: vi.fn(() => ({dispose: vi.fn()})),
            onDidChangeModelContent: vi.fn(() => ({dispose: vi.fn()})),
            onDidChangeModel: vi.fn(() => ({dispose: vi.fn()})),
            onKeyDown: vi.fn(() => ({dispose: vi.fn()})),
            trigger: vi.fn(),
        };
        const monaco = {
            KeyMod: {CtrlCmd: 1, Shift: 2, Alt: 4},
            languages: {registerRenameProvider: vi.fn(() => ({dispose: vi.fn()}))},
            KeyCode: {KeyX: 8, KeyC: 16, KeyV: 32, Enter: 64, KeyF: 128, KeyA: 256},
            Range: class {
                constructor(
                    public startLineNumber: number,
                    public startColumn: number,
                    public endLineNumber: number,
                    public endColumn: number,
                ) {}
            },
        };
        act(() => {
            monacoRenderState.onMount?.(editor, monaco);
        });
        const formatAction = addAction.mock.calls
            .map(([descriptor]) => descriptor as {id: string; run: (ed: unknown) => Promise<void>})
            .find((descriptor) => descriptor.id === 'tabularis.formatSql');
        expect(formatAction).toBeDefined();
        await act(async () => {
            await formatAction?.run(editor);
        });
        expect(resolveRelation).toHaveBeenCalledWith({name: 'users'});
        expect(executeEdits).toHaveBeenCalledTimes(1);
        expect(currentValue).toContain('[First Name]');
        expect(currentValue).toContain('[order]');
        expect(currentValue.trimEnd().endsWith(';')).toBe(true);
    });
});

describe('SqlEditorWrapper SQL smells', () => {
    const mountWithSmells = (smells: boolean, sqlSmellsEnabled: boolean) => {
        monacoRenderState.onMount = undefined;
        const sql = 'SELECT * FROM users;';
        const smellsWrapper = ({children}: {children: ReactNode}) => (
            <SettingsContext.Provider
                value={{...settingsValue, settings: {...DEFAULT_SETTINGS, sqlSmellsEnabled}}}
            >
                {children}
            </SettingsContext.Provider>
        );
        render(
            <SqlEditorWrapper
                initialValue={sql}
                dialect="postgres"
                smells={smells}
                onChange={vi.fn()}
                onRun={vi.fn()}
            />,
            {wrapper: smellsWrapper},
        );
        const model = {
            getValue: () => sql,
            getVersionId: () => 1,
            getLanguageId: () => 'sql',
            getPositionAt: (offset: number) => ({lineNumber: 1, column: offset + 1}),
            onDidChangeContent: vi.fn(() => ({dispose: vi.fn()})),
            isDisposed: () => false,
        };
        const editor = {
            addAction: vi.fn(),
            addCommand: vi.fn(),
            onDidDispose: vi.fn(),
            dispose: vi.fn(),
            getContribution: vi.fn(() => null),
            getModel: () => model,
            getPosition: () => null,
            getSelection: () => null,
            createDecorationsCollection: vi.fn(() => ({clear: vi.fn(), set: vi.fn()})),
            onDidChangeCursorSelection: vi.fn(() => ({dispose: vi.fn()})),
            onDidChangeModelContent: vi.fn(() => ({dispose: vi.fn()})),
            onDidChangeModel: vi.fn(() => ({dispose: vi.fn()})),
            onKeyDown: vi.fn(() => ({dispose: vi.fn()})),
        };
        const setModelMarkers = vi.fn();
        const registerCodeActionProvider = vi.fn(() => ({dispose: vi.fn()}));
        const monaco = {
            KeyMod: {CtrlCmd: 1, Shift: 2, Alt: 4},
            KeyCode: {KeyX: 8, KeyC: 16, KeyV: 32, Enter: 64, KeyF: 128, KeyA: 256},
            MarkerSeverity: {Error: 8, Warning: 4, Info: 2},
            editor: {setModelMarkers, registerCommand: vi.fn(() => ({dispose: vi.fn()}))},
            languages: {
                registerCodeActionProvider,
                registerRenameProvider: vi.fn(() => ({dispose: vi.fn()})),
            },
        };
        act(() => {
            monacoRenderState.onMount?.(editor, monaco);
        });
        return {setModelMarkers, registerCodeActionProvider};
    };

    it('marks smells and offers quick-fixes when the prop and the setting are on', () => {
        const {setModelMarkers, registerCodeActionProvider} = mountWithSmells(true, true);
        expect(setModelMarkers).toHaveBeenCalledWith(expect.anything(), 'tabularis-sql-smells', [
            expect.objectContaining({code: 'selectStar', startColumn: 8, endColumn: 9}),
        ]);
        expect(registerCodeActionProvider).toHaveBeenCalledWith('sql', expect.anything());
    });

    it.each([
        [false, true],
        [true, false],
    ])('stays off with smells=%s and the setting %s', (smells, enabled) => {
        const {setModelMarkers, registerCodeActionProvider} = mountWithSmells(smells, enabled);
        expect(setModelMarkers).not.toHaveBeenCalled();
        expect(registerCodeActionProvider).not.toHaveBeenCalled();
    });
});
