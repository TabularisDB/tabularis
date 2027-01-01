import {useMonacoVimMode} from '@/hooks/useMonacoVimMode';
import {VIM_STATUS_LINE_HEIGHT} from '@/utils/editorLayout';
import React, {useRef, useCallback, useContext, useEffect, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import type {OnMount, BeforeMount} from '@monaco-editor/react';
import {MonacoEditor} from './LazyMonaco';
import {SqlEditorCursorStatus} from './SqlEditorCursorStatus';
import type * as Monaco from 'monaco-editor';
import {useEditorTheme} from '@/hooks/useEditorTheme';
import {loadMonacoTheme} from '@/themes/themeUtils';
import {usePlatformCapabilities} from '@/hooks/usePlatformCapabilities';
import {getMonacoThemeId} from '@/themes/themeRuntime';
import {useSettings} from '@/hooks/useSettings';
import {useToast} from '@/hooks/useToast';
import {useAiInlineCompletion} from '@/hooks/useAiInlineCompletion';
import type {AiInlineContext} from '@/utils/aiInlineCompletion';
import {useKeybindings} from '@/hooks/useKeybindings';
import {CommandPaletteDispatchContext} from '@/contexts/CommandPaletteContext';
import {getFontCSS} from '@/utils/settings';
import {EDITOR_FONT_SIZE_DEFAULT, stepEditorFontSize} from '@/utils/editorFontSize';
import {
    splitBatches,
    findStatementAtOffset,
    type DialectInput,
    type Statement,
} from '@/utils/sqlSplitter';
import {
    DEFAULT_SQL_FORMAT_PRESET,
    extractCteNamesAtOffset,
    extractSimpleFromTableNames,
    formatSqlWithStyle,
    isSqlFormatPresetId,
    shouldInsertSemicolonsForSelection,
    type SqlFormatContext,
} from '@/utils/sqlFormatStyles';
import type {DriverCapabilities} from '@/types/plugins';
import {loadTableColumns} from '@/utils/sqlActions/tableColumns';
import {
    expandWildcardsInEditor,
    hideBuiltInRename,
    insertSemicolonsInEditor,
    qualifyObjectNamesInEditor,
    registerAliasRenameProvider,
    SQL_EDITOR_ACTIONS,
} from '@/utils/sqlEditorActions';
import {toSqlList} from '@/utils/editor';
import {getSqlInvisibleCharacterEdits} from '@/utils/sqlInvisibleCharacters';
import {isTextCompositionKeyEvent} from '@/utils/keyboardEvents';
import {registerPendingEditorFlush} from '@/utils/pendingEditorChanges';
import type {RunContext} from '@/utils/runTarget';
import {registerSqlFoldingProvider, setSqlFoldingDialect} from '@/utils/sqlFolding';
import {installSqlFoldPreview} from '@/utils/sqlFoldPreview';
import {
    installSqlEditorBookmarks,
    SQL_BOOKMARK_ACTIONS,
    SQL_BOOKMARK_SHORTCUTS,
    type SqlBookmarkCommand,
} from '@/utils/sqlEditorBookmarks';
import {
    installStatementRunButtons,
    STATEMENT_RUN_BUTTONS_DEBOUNCE_MS,
} from '@/utils/sqlStatementRunButtons';
import {
    buildStatementOutline,
    findCurrentOutlineIndex,
    type StatementOutlineEntry,
} from '@/utils/sqlStatementOutline';
import {SqlStatementOutline} from './SqlStatementOutline';
import {
    useSqlDiagnostics,
    type SqlDiagnosticsOptions,
    type SqlDiagnosticsTarget,
} from '@/hooks/useSqlDiagnostics';
import {useSqlSmells, type SqlSmellsOptions} from '@/hooks/useSqlSmells';
import {disabledSmellRules} from '@/utils/sqlSmells/analyze';
import {
    getEditorCursorStatus,
    isSameEditorCursorStatus,
    type EditorCursorStatus,
} from '@/utils/editorCursorStatus';

export interface SqlFormatMetadataOptions extends SqlDiagnosticsOptions {
    /** Active driver capabilities used for dialect-accurate identifier quoting. */
    capabilities?: DriverCapabilities | null;
}

interface SqlEditorWrapperProps {
    initialValue: string;
    onChange: (value: string) => void;
    onRun: () => void;
    onMount?: OnMount;
    height?: string | number;
    options?: React.ComponentProps<typeof MonacoEditor>['options'];
    editorKey?: string;
    /**
     * When provided, highlights the statement the cursor is currently inside.
     * A dialect name or the connection's resolved syntax (`resolveSqlSyntax`).
     */
    dialect?: DialectInput;
    /** Run the whole editor content (Mod+Shift+Enter). */
    onRunAll?: () => void;
    /**
     * Run the statement under the cursor, then move the cursor to the next
     * statement (remappable `run_statement_and_advance` shortcut). Editors
     * that don't pass it leave the key combination to Monaco.
     */
    onRunStatementAndAdvance?: () => void;
    /**
     * Shows a run button in the gutter beside each statement and calls this
     * with the statement's SQL when one is clicked. Requires `dialect`; omit
     * to keep the gutter empty.
     */
    onRunStatement?: (sql: string) => void;
    /**
     * Notified whenever what Run would execute changes: whether a selection is
     * active and how many statements the buffer holds. Lets the toolbar label
     * the button with its actual target. Requires `dialect`.
     */
    onRunContextChange?: (context: RunContext) => void;
    onEditSelectionWithAi?: () => void;
    /**
     * Offers the statement outline: a panel listing each statement with its line
     * and a preview, opened by the `toggle_statement_outline` shortcut or the
     * context menu. Omit to leave it out; pass `false` for an editor that is not
     * the active one, which closes it. Choosing an entry only moves the caret.
     */
    statementOutline?: boolean;
    /** Shows the complete query when hovering a collapsed fold. */
    foldPreview?: boolean;
    /** Line bookmarks for this editor only, with toggle, next, previous and clear commands. */
    bookmarks?: boolean;
    /**
     * Shows the primary cursor's line and column, and the selection size, in
     * the editor's bottom-left corner. Off by default so embedded editors
     * (notebook cells, modals) keep their layout.
     */
    cursorStatus?: boolean;
    /**
     * Publishes metadata-aware diagnostics (unresolved tables, columns and
     * aliases) as editor markers. Omit to leave the editor without them.
     */
    diagnostics?: SqlDiagnosticsOptions;
    /**
     * Marks advisory SQL smells, with quick-fixes, while the `sqlSmellsEnabled`
     * setting is on. Omit to leave the editor without them.
     */
    smells?: boolean;
    /**
     * Authoritative relation metadata resolver and driver capabilities bound to
     * the consumer's exact connection/database/schema target for Format SQL
     * post-actions (star expansion and identifier qualification), independent of
     * diagnostics.
     */
    formatMetadata?: SqlFormatMetadataOptions;
    /** Present only for the active SQL editor; absence cancels inline requests. */
    inlineCompletion?: AiInlineContext;
}

function isLinux(): boolean {
    if (typeof navigator === 'undefined') return false;
    const platform =
        (navigator as Navigator & {userAgentData?: {platform?: string}}).userAgentData?.platform ??
        navigator.platform;
    return platform.toUpperCase().includes('LINUX');
}

type EditorZoomAction = 'in' | 'out' | 'reset';

/**
 * Maps a key event to a font zoom action. Zoom in also accepts `+`, which is
 * what layouts that need Shift for `=` report, by matching it as `=`.
 */
function getEditorZoomAction(
    event: KeyboardEvent,
    matches: (event: KeyboardEvent, id: string) => boolean,
): EditorZoomAction | null {
    if (matches(event, 'editor_zoom_in')) return 'in';
    if (
        event.key === '+' &&
        matches(
            new KeyboardEvent('keydown', {
                key: '=',
                code: event.code,
                ctrlKey: event.ctrlKey,
                metaKey: event.metaKey,
                altKey: event.altKey,
            }),
            'editor_zoom_in',
        )
    ) {
        return 'in';
    }
    if (matches(event, 'editor_zoom_out')) return 'out';
    if (matches(event, 'editor_zoom_reset')) return 'reset';
    return null;
}

/** Debounced onChange emissions remembered until the consumer echoes them back. */
const MAX_PENDING_ECHOES = 50;

// Internal component that resets when key changes
const SqlEditorInternal = ({
    initialValue,
    onChange,
    onRun,
    onMount,
    height = '100%',
    options,
    dialect,
    onRunAll,
    onRunStatementAndAdvance,
    onRunStatement,
    onRunContextChange,
    onEditSelectionWithAi,
    foldPreview = false,
    statementOutline,
    bookmarks = false,
    cursorStatus = false,
    diagnostics,
    smells = false,
    formatMetadata,
    inlineCompletion,
    editorKey,
}: SqlEditorWrapperProps & {editorKey: string}) => {
    const platform = usePlatformCapabilities();
    const updateTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // Emits the change the debounce is holding back, if any.
    const pendingChangeRef = useRef<(() => void) | null>(null);
    const {t} = useTranslation();
    const {showToast} = useToast();
    const editorRef = useRef<Parameters<OnMount>[0] | null>(null);
    const monacoRef = useRef<typeof Monaco | null>(null);
    const [mountedEditor, setMountedEditor] = useState<Parameters<OnMount>[0] | null>(null);
    const [vimStatusNode, setVimStatusNode] = useState<HTMLDivElement | null>(null);
    const foldPreviewRef = useRef<Monaco.IDisposable | null>(null);
    const bookmarksRef = useRef<Monaco.IDisposable | null>(null);
    // The status is per editor instance: two mounted editors never share it.
    const [editorCursorStatus, setEditorCursorStatus] = useState<EditorCursorStatus | null>(null);
    const [diagnosticsTarget, setDiagnosticsTarget] = useState<SqlDiagnosticsTarget | null>(null);
    useSqlDiagnostics(diagnosticsTarget, diagnostics);
    useAiInlineCompletion(diagnosticsTarget, inlineCompletion);
    useEffect(() => {
        if (!mountedEditor || !onEditSelectionWithAi) return;
        const action = mountedEditor.addAction({
            id: 'tabularis.ai.editSelection',
            label: t('ai.editSelection'),
            contextMenuGroupId: 'navigation',
            contextMenuOrder: 1.7,
            precondition: 'editorHasSelection && !editorHasMultipleSelections && !editorReadonly',
            run: onEditSelectionWithAi,
        });
        return () => action.dispose();
    }, [mountedEditor, onEditSelectionWithAi, t]);
    const cursorStatusListenersRef = useRef<Monaco.IDisposable[]>([]);
    const onRunRef = useRef(onRun);
    onRunRef.current = onRun;
    const onRunAllRef = useRef(onRunAll);
    onRunAllRef.current = onRunAll;
    const onRunStatementAndAdvanceRef = useRef(onRunStatementAndAdvance);
    onRunStatementAndAdvanceRef.current = onRunStatementAndAdvance;
    const onRunStatementRef = useRef(onRunStatement);
    onRunStatementRef.current = onRunStatement;
    const statementRunButtons = onRunStatement !== undefined && dialect !== undefined;
    const onRunContextChangeRef = useRef(onRunContextChange);
    onRunContextChangeRef.current = onRunContextChange;
    const lastRunContextRef = useRef<RunContext | null>(null);
    const refreshRunContextRef = useRef<(() => void) | null>(null);
    const dialectRef = useRef(dialect);
    dialectRef.current = dialect;
    const diagnosticsRef = useRef(diagnostics);
    diagnosticsRef.current = diagnostics;
    const formatMetadataRef = useRef(formatMetadata);
    formatMetadataRef.current = formatMetadata;
    // Keyed on the model's version id: cursor and selection events fire per
    // keystroke and per mouse move during a drag-select, and comparing version
    // ids skips even the O(n) getValue() that a text-keyed cache would need.
    const lastSplitRef = useRef<{
        model: Monaco.editor.ITextModel | null;
        versionId: number;
        dialect: DialectInput;
        statements: Statement[];
    }>({model: null, versionId: -1, dialect: undefined, statements: []});
    const getStatements = useCallback((model: Monaco.editor.ITextModel): Statement[] => {
        const versionId = model.getVersionId();
        const currentDialect = dialectRef.current;
        if (
            lastSplitRef.current.model !== model ||
            lastSplitRef.current.versionId !== versionId ||
            lastSplitRef.current.dialect !== currentDialect
        ) {
            lastSplitRef.current = {
                model,
                versionId,
                dialect: currentDialect,
                statements: splitBatches(model.getValue(), currentDialect),
            };
        }
        return lastSplitRef.current.statements;
    }, []);
    const statementOutlineRef = useRef(statementOutline);
    statementOutlineRef.current = statementOutline;
    // The entries are read from the model's text at `versionId`: an entry is only
    // trusted while the model is still at that version.
    const [outline, setOutline] = useState<{
        entries: StatementOutlineEntry[];
        currentIndex: number;
        versionId: number;
        dialect: DialectInput;
    } | null>(null);
    const outlineRef = useRef(outline);
    outlineRef.current = outline;
    const readOutline = useCallback(
        (editor: Parameters<OnMount>[0]) => {
            const model = editor.getModel();
            if (!model) return null;
            const entries = buildStatementOutline(
                model.getValue(),
                getStatements(model),
                dialectRef.current,
            );
            const position = editor.getPosition();
            return {
                entries,
                currentIndex: findCurrentOutlineIndex(
                    entries,
                    position ? model.getOffsetAt(position) : 0,
                ),
                versionId: model.getVersionId(),
                dialect: dialectRef.current,
            };
        },
        [getStatements],
    );
    const toggleStatementOutline = useCallback(() => {
        const editor = editorRef.current;
        if (!editor || !statementOutlineRef.current) return;
        setOutline(outlineRef.current ? null : readOutline(editor));
    }, [readOutline]);
    const toggleStatementOutlineRef = useRef(toggleStatementOutline);
    toggleStatementOutlineRef.current = toggleStatementOutline;
    const closeStatementOutline = useCallback(() => {
        setOutline(null);
        editorRef.current?.focus();
    }, []);
    const goToOutlineEntry = useCallback(
        (entry: StatementOutlineEntry) => {
            const editor = editorRef.current;
            const model = editor?.getModel();
            const shown = outlineRef.current;
            if (!editor || !model || !shown) return;
            let target: StatementOutlineEntry | undefined = entry;
            if (model.getVersionId() !== shown.versionId || shown.dialect !== dialectRef.current) {
                // The text or dialect changed since the list was built: never apply its offset.
                const fresh = readOutline(editor);
                setOutline(fresh);
                // Follow the pick only when its text names one statement both before
                // and after the edit. Otherwise the fresh list stays open for a new pick.
                const sameText = (entries: readonly StatementOutlineEntry[]) =>
                    entries.filter(({text}) => text === entry.text);
                const after = sameText(fresh?.entries ?? []);
                target =
                    sameText(shown.entries).length === 1 && after.length === 1
                        ? after[0]
                        : undefined;
            }
            if (!target) return;
            const position = model.getPositionAt(target.offset);
            editor.setPosition(position);
            editor.revealPositionInCenterIfOutsideViewport(position);
            editor.focus();
        },
        [readOutline],
    );
    const outlineOpen = outline !== null;
    // Keeps the open outline in step with the buffer: the list is rebuilt once
    // typing settles or the dialect changes, and the current statement follows the caret.
    useEffect(() => {
        if (!outlineOpen || !mountedEditor) return;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const refresh = () => {
            timer = null;
            setOutline(readOutline(mountedEditor));
        };
        const schedule = () => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(refresh, STATEMENT_RUN_BUTTONS_DEBOUNCE_MS);
        };
        if (outlineRef.current && outlineRef.current.dialect !== dialect) schedule();
        const disposables = [
            mountedEditor.onDidChangeModelContent(schedule),
            mountedEditor.onDidChangeModel(schedule),
            mountedEditor.onDidChangeCursorSelection(() => {
                const shown = outlineRef.current;
                const model = mountedEditor.getModel();
                const position = mountedEditor.getPosition();
                if (!shown || !model || !position) return;
                const currentIndex = findCurrentOutlineIndex(
                    shown.entries,
                    model.getOffsetAt(position),
                );
                if (currentIndex !== shown.currentIndex) setOutline({...shown, currentIndex});
            }),
        ];
        return () => {
            if (timer) clearTimeout(timer);
            disposables.forEach((disposable) => disposable.dispose());
        };
    }, [outlineOpen, mountedEditor, readOutline, dialect]);
    // When this editor stops being the active one its outline goes away.
    useEffect(() => {
        if (!statementOutline) return;
        return () => setOutline(null);
    }, [statementOutline]);

    const editorTheme = useEditorTheme();
    const {settings, updateSetting} = useSettings();
    const {matchesShortcut} = useKeybindings();
    const commandPaletteDispatch = useContext(CommandPaletteDispatchContext);
    const matchesShortcutRef = useRef(matchesShortcut);
    matchesShortcutRef.current = matchesShortcut;
    const togglePaletteRef = useRef(commandPaletteDispatch?.togglePalette);
    togglePaletteRef.current = commandPaletteDispatch?.togglePalette;
    const vimEnabled = settings.editorVimMode ?? false;
    const smellsEnabled = smells && settings.sqlSmellsEnabled === true;
    const smellCapabilities = formatMetadata?.capabilities;
    const smellRulesSetting = settings.sqlSmellsDisabledRules;
    const smellsOptions = useMemo<SqlSmellsOptions | undefined>(
        () =>
            smellsEnabled
                ? {
                      dialect,
                      capabilities: smellCapabilities,
                      disabledRules: disabledSmellRules(smellRulesSetting),
                      getMetadata: () => formatMetadataRef.current ?? diagnosticsRef.current,
                  }
                : undefined,
        [smellsEnabled, dialect, smellCapabilities, smellRulesSetting],
    );
    useSqlSmells(diagnosticsTarget, smellsOptions);
    const isRunShortcut = useCallback(
        (event: KeyboardEvent) =>
            ['run_query', 'run_query_editor', 'run_all', 'run_all_editor'].some((id) =>
                matchesShortcutRef.current(event, id),
            ),
        [],
    );
    useMonacoVimMode(mountedEditor, vimStatusNode, vimEnabled, isRunShortcut);

    // Read from the zoom shortcuts, so they always step from the saved size.
    const settingsRef = useRef(settings);
    settingsRef.current = settings;
    const editorFontSizeRef = useRef(settings.editorFontSize);
    editorFontSizeRef.current = settings.editorFontSize;
    const updateSettingRef = useRef(updateSetting);
    updateSettingRef.current = updateSetting;

    // Dispose editor on unmount to prevent "domNode" errors from ResizeObserver
    // firing after the DOM container is removed (e.g., cell deletion/movement)
    useEffect(() => {
        return () => {
            if (updateTimeoutRef.current) {
                clearTimeout(updateTimeoutRef.current);
            }
            pendingChangeRef.current = null;
            foldPreviewRef.current?.dispose();
            foldPreviewRef.current = null;
            bookmarksRef.current?.dispose();
            bookmarksRef.current = null;
            for (const listener of cursorStatusListenersRef.current) listener.dispose();
            cursorStatusListenersRef.current = [];
            editorRef.current?.dispose();
            editorRef.current = null;
            monacoRef.current = null;
        };
    }, []);

    // Values handed to onChange that the consumer has not echoed back through
    // initialValue yet. Bounded because other consumers may drop updates or
    // defer echoing them back.
    const pendingEchoesRef = useRef<string[]>([]);

    // Sync editor value only when initialValue changes externally (e.g., a saved
    // query loaded into the tab). Preserve cursor position to avoid jumping to
    // start.
    //
    // The debounced onChange flush re-renders the consumer asynchronously, so by
    // the time initialValue comes back it can already be stale: keystrokes typed
    // in between are in the editor but not in initialValue. Writing it back with
    // setValue would drop them (#731), so an echo of our own emission is never
    // applied. Anything else is an external change and wins over pending edits.
    useEffect(() => {
        const pendingEchoes = pendingEchoesRef.current;
        const echoIndex = pendingEchoes.indexOf(initialValue);
        if (echoIndex !== -1) {
            pendingEchoes.splice(0, echoIndex + 1);
            return;
        }
        const editor = editorRef.current;
        if (editor && initialValue !== editor.getValue()) {
            if (updateTimeoutRef.current) {
                clearTimeout(updateTimeoutRef.current);
                updateTimeoutRef.current = null;
            }
            pendingChangeRef.current = null;
            pendingEchoes.length = 0;
            const position = editor.getPosition();
            const selections = editor.getSelections();
            editor.setValue(initialValue);
            if (position) editor.setPosition(position);
            if (selections && selections.length > 0) editor.setSelections(selections);
        }
    }, [initialValue]);

    useEffect(() => {
        setSqlFoldingDialect(editorRef.current?.getModel() ?? null, dialect);
    }, [dialect]);

    // Run buttons beside each statement. Reinstalled when the consumer turns
    // them on or off, or the language changes their labels.
    useEffect(() => {
        const monaco = monacoRef.current;
        if (!mountedEditor || !monaco || !statementRunButtons) return;
        const installation = installStatementRunButtons(mountedEditor, monaco, {
            getStatements,
            getDialect: () => dialectRef.current,
            onRun: (sql) => onRunStatementRef.current?.(sql),
            getLabel: (line) => t('editor.runStatementOnLine', {line}),
            getTooltip: () => t('editor.runStatementGutterTooltip'),
        });
        return () => installation.dispose();
    }, [mountedEditor, statementRunButtons, getStatements, t]);

    // Update Monaco theme when theme changes
    useEffect(() => {
        if (editorRef.current && monacoRef.current) {
            loadMonacoTheme(editorTheme, monacoRef.current);
        }
    }, [editorTheme]);

    // Monaco measures glyph widths once and does not re-measure when a webfont
    // finishes loading, so a freshly selected bundled font renders with stale
    // fallback metrics until forced. Remeasure once the font is ready.
    useEffect(() => {
        const monaco = monacoRef.current;
        if (!monaco) return;
        monaco.editor.remeasureFonts();
        const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
        if (!fonts) return;
        let cancelled = false;
        fonts
            .load(`16px "${settings.editorFontFamily ?? 'JetBrains Mono'}"`)
            .then(() => {
                if (!cancelled) monaco.editor.remeasureFonts();
            })
            .catch(() => {});
        return () => {
            cancelled = true;
        };
    }, [settings.editorFontFamily]);

    // All editors stay mounted (hidden tabs use display:none) and a hidden
    // editor's notifications are dropped, so on becoming the active tab the
    // consumer's run context still describes the previous tab. Re-announce it.
    useEffect(() => {
        if (onRunContextChange) {
            lastRunContextRef.current = null;
            refreshRunContextRef.current?.();
        }
    }, [onRunContextChange]);

    const handleChange = useCallback(
        (val: string | undefined) => {
            const newValue = val || '';

            if (updateTimeoutRef.current) {
                clearTimeout(updateTimeoutRef.current);
            }

            const emit = () => {
                updateTimeoutRef.current = null;
                pendingChangeRef.current = null;
                const pendingEchoes = pendingEchoesRef.current;
                pendingEchoes.push(newValue);
                if (pendingEchoes.length > MAX_PENDING_ECHOES) pendingEchoes.shift();
                onChange(newValue);
            };
            pendingChangeRef.current = emit;
            updateTimeoutRef.current = setTimeout(emit, 300);
        },
        [onChange],
    );

    // Lets exports read the text on screen instead of waiting for the debounce.
    useEffect(
        () =>
            registerPendingEditorFlush(() => {
                const emit = pendingChangeRef.current;
                if (!emit) return;
                if (updateTimeoutRef.current) {
                    clearTimeout(updateTimeoutRef.current);
                }
                emit();
            }),
        [],
    );

    const handleBeforeMount: BeforeMount = (monaco) => {
        // Load Monaco theme and SQL language features before the editor is created.
        loadMonacoTheme(editorTheme, monaco);
        registerSqlFoldingProvider(monaco);
    };

    const tauriPaste = async (ed: Monaco.editor.ICodeEditor) => {
        try {
            const text = await platform.readClipboard();
            const selections = ed.getSelections();
            if (selections && selections.length > 0 && text) {
                const lines = text.split('\n');
                const edits = selections.map((sel, i) => ({
                    range: sel,
                    text: lines.length === selections.length ? lines[i] : text,
                    forceMoveMarkers: true,
                }));
                ed.executeEdits('paste', edits);
                ed.pushUndoStop();
            }
        } catch (err) {
            console.error('Failed to read clipboard:', err);
        }
    };

    const getSelectedText = (ed: Monaco.editor.ICodeEditor): string => {
        const model = ed.getModel();
        const selections = ed.getSelections();
        if (!model || !selections || selections.length === 0) return '';
        const nonEmpty = selections.filter((sel) => !sel.isEmpty());
        // With no selection, Monaco's copy/cut act on the whole current line.
        if (nonEmpty.length === 0) {
            const line = ed.getPosition()?.lineNumber;
            return line ? model.getLineContent(line) + '\n' : '';
        }
        return nonEmpty.map((sel) => model.getValueInRange(sel)).join('\n');
    };

    const tauriCopy = async (ed: Monaco.editor.ICodeEditor) => {
        try {
            const text = getSelectedText(ed);
            if (text) await platform.writeClipboard(text);
        } catch (err) {
            console.error('Failed to write clipboard:', err);
        }
    };

    const tauriCut = async (ed: Monaco.editor.ICodeEditor) => {
        try {
            const text = getSelectedText(ed);
            if (!text) return;
            await platform.writeClipboard(text);
            const model = ed.getModel();
            const selections = ed.getSelections();
            if (!model || !selections) return;
            const nonEmpty = selections.filter((sel) => !sel.isEmpty());
            if (nonEmpty.length > 0) {
                ed.executeEdits(
                    'cut',
                    nonEmpty.map((sel) => ({range: sel, text: ''})),
                );
            } else {
                const line = ed.getPosition()?.lineNumber;
                if (line) {
                    const range = new monacoRef.current!.Range(line, 1, line + 1, 1);
                    ed.executeEdits('cut', [{range, text: ''}]);
                }
            }
            ed.pushUndoStop();
        } catch (err) {
            console.error('Failed to cut to clipboard:', err);
        }
    };

    const handleEditorMount: OnMount = (editor, monaco) => {
        editorRef.current = editor;
        setMountedEditor(editor);
        monacoRef.current = monaco;
        setDiagnosticsTarget({editor, monaco});
        setSqlFoldingDialect(editor.getModel(), dialectRef.current);
        if (foldPreview) {
            foldPreviewRef.current = installSqlFoldPreview(
                editor,
                monaco,
                () => dialectRef.current,
            );
        }

        if (bookmarks) {
            bookmarksRef.current = installSqlEditorBookmarks(
                editor,
                monaco,
                {
                    toggle: t('editor.bookmarks.toggle'),
                    next: t('editor.bookmarks.next'),
                    previous: t('editor.bookmarks.previous'),
                    clear: t('editor.bookmarks.clear'),
                },
                editorKey,
            );
        }

        if (typeof document !== 'undefined' && document.fonts) {
            document.fonts.ready.then(() => monaco.editor.remeasureFonts());
        }

        editor.addAction({
            id: 'tabularis.selectCurrentStatement',
            label: t('editor.selectCurrentStatement'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.4,
            run: (ed) => {
                const model = ed.getModel();
                const position = ed.getPosition();
                if (!model || !position) return;
                const offset = model.getOffsetAt(position);
                const statement = findStatementAtOffset(getStatements(model), offset);
                if (!statement || offset < statement.range.start) return;
                // The parser's range excludes the delimiter, matching Run.
                const start = model.getPositionAt(statement.range.start);
                const end = model.getPositionAt(statement.range.end);
                if (offset > statement.range.end) {
                    // A caret after the delimiter or trailing spaces still belongs to
                    // this statement's line. Separate blank lines remain a no-op.
                    if (position.lineNumber !== end.lineNumber) return;
                    const gap = model.getValue().slice(statement.range.end, offset);
                    if (!/^[ \t]*;?[ \t]*$/.test(gap)) return;
                }
                ed.setSelection({
                    startLineNumber: start.lineNumber,
                    startColumn: start.column,
                    endLineNumber: end.lineNumber,
                    endColumn: end.column,
                });
                ed.focus();
            },
        });

        if (statementOutline !== undefined) {
            editor.addAction({
                id: 'tabularis.toggleStatementOutline',
                label: t('editor.statementOutline.toggle'),
                contextMenuGroupId: 'navigation',
                contextMenuOrder: 1.5,
                run: () => toggleStatementOutlineRef.current(),
            });
        }

        // Register custom Cut/Copy/Paste actions using the Tauri clipboard API.
        // Monaco's built-ins rely on document.execCommand, which silently fails
        // inside the WebView on some Linux setups.
        editor.addAction({
            id: 'tauri.clipboardCut',
            label: 'Cut',
            contextMenuGroupId: '9_cutcopypaste',
            contextMenuOrder: 0,
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyX],
            run: tauriCut,
        });

        editor.addAction({
            id: 'tauri.clipboardCopy',
            label: 'Copy',
            contextMenuGroupId: '9_cutcopypaste',
            contextMenuOrder: 1,
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyC],
            run: tauriCopy,
        });

        editor.addAction({
            id: 'tauri.clipboardPaste',
            label: 'Paste',
            contextMenuGroupId: '9_cutcopypaste',
            contextMenuOrder: 2,
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyV],
            run: tauriPaste,
        });

        // Remove the built-in Cut/Copy/Paste from the context menu (they don't work in Tauri)
        const contextMenuContrib = editor.getContribution('editor.contrib.contextmenu');
        if (contextMenuContrib) {
            const contrib = contextMenuContrib as unknown as Record<string, unknown>;
            const orig = contrib._getMenuActions;
            if (typeof orig === 'function') {
                contrib._getMenuActions = function (...args: unknown[]) {
                    const actions: {id?: string}[] = (
                        orig as (...a: unknown[]) => {id?: string}[]
                    ).apply(this, args);
                    const builtIns = new Set([
                        'editor.action.clipboardCutAction',
                        'editor.action.clipboardCopyAction',
                        'editor.action.clipboardPasteAction',
                        // "Rename alias" below runs it under its own name.
                        'editor.action.rename',
                    ]);
                    return actions.filter((a) => !a.id || !builtIns.has(a.id));
                };
            }
        }

        // Scope run shortcuts to this editor. Monaco shares addCommand bindings
        // across editors, even after the registering editor has been closed.
        const runAction = editor.addAction({
            id: 'tabularis.runQuery',
            label: t('sidebar.runQuery'),
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter],
            run: () => onRunRef.current(),
        });
        const runAllAction = editor.addAction({
            id: 'tabularis.runAll',
            label: t('editor.runAll'),
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter],
            run: () => onRunAllRef.current?.(),
        });
        editor.onDidDispose(() => {
            runAction.dispose();
            runAllAction.dispose();
        });

        // Format SQL action (Shift+Alt+F) — uses the existing formatSql utility
        editor.addAction({
            id: 'tabularis.formatSql',
            label: 'Format SQL',
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.5,
            keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyF],
            run: async (ed) => {
                const model = ed.getModel();
                if (!model) return;

                const selection = ed.getSelection();
                const hasSelection = selection && !selection.isEmpty();
                const sqlDialect = dialectRef.current;
                const currentSettings = settingsRef.current;
                const activePreset = isSqlFormatPresetId(currentSettings.formatterPreset)
                    ? currentSettings.formatterPreset
                    : DEFAULT_SQL_FORMAT_PRESET;
                const postActions = {
                    insertSemicolons: currentSettings.formatterInsertSemicolons === true,
                    qualifyIdentifiers: currentSettings.formatterQualifyIdentifiers === true,
                    expandStar: currentSettings.formatterExpandStar === true,
                };
                const fullText = model.getValue();
                const selectedText = hasSelection ? model.getValueInRange(selection) : null;
                const targetSql = selectedText ?? fullText;
                const initialVersionId = model.getVersionId();
                const metadataSourceAtStart = formatMetadataRef.current ?? diagnosticsRef.current;
                const capabilitiesAtStart = formatMetadataRef.current?.capabilities ?? null;
                const contextKeyAtStart = metadataSourceAtStart?.contextKey;
                const enclosingCtes = hasSelection
                    ? extractCteNamesAtOffset(
                          fullText,
                          model.getOffsetAt(selection.getStartPosition()),
                          sqlDialect,
                          capabilitiesAtStart,
                      )
                    : [];

                let formatContext: SqlFormatContext | undefined =
                    enclosingCtes.length > 0 || capabilitiesAtStart
                        ? {
                              ...(capabilitiesAtStart ? {capabilities: capabilitiesAtStart} : {}),
                              ...(enclosingCtes.length > 0 ? {excludedCtes: enclosingCtes} : {}),
                          }
                        : undefined;
                if (
                    metadataSourceAtStart?.resolveRelation &&
                    (postActions.expandStar || postActions.qualifyIdentifiers)
                ) {
                    const tableNames = extractSimpleFromTableNames(
                        targetSql,
                        sqlDialect,
                        enclosingCtes,
                        capabilitiesAtStart,
                    ).slice(0, 10);
                    if (tableNames.length > 0) {
                        const tableColumns = await loadTableColumns(
                            metadataSourceAtStart.resolveRelation,
                            tableNames.map((name) => ({name})),
                        );

                        const currentMetadataSource =
                            formatMetadataRef.current ?? diagnosticsRef.current;
                        if (
                            model.isDisposed() ||
                            model.getVersionId() !== initialVersionId ||
                            currentMetadataSource?.contextKey !== contextKeyAtStart
                        ) {
                            return;
                        }
                        if (Object.keys(tableColumns).length > 0) {
                            formatContext = {
                                ...formatContext,
                                tableColumns,
                            };
                        }
                    }
                }

                const insertSemicolons =
                    postActions.insertSemicolons &&
                    (!hasSelection ||
                        shouldInsertSemicolonsForSelection(
                            fullText,
                            model.getOffsetAt(selection.getStartPosition()),
                            model.getOffsetAt(selection.getEndPosition()),
                            sqlDialect,
                        ));

                const styleConfig = {
                    preset: activePreset,
                    overrides: {
                        keywordCase: currentSettings.formatterKeywordCase ?? undefined,
                        indentStyle: currentSettings.formatterIndentStyle ?? undefined,
                        tabWidth: currentSettings.formatterTabWidth ?? undefined,
                        useTabs: currentSettings.formatterUseTabs ?? undefined,
                        functionCase: currentSettings.formatterFunctionCase ?? undefined,
                        linesBetweenQueries:
                            currentSettings.formatterLinesBetweenQueries ?? undefined,
                        denseOperators: currentSettings.formatterDenseOperators ?? undefined,
                    },
                    postActions: {
                        ...postActions,
                        insertSemicolons,
                    },
                    context: formatContext,
                };

                if (hasSelection && selectedText !== null) {
                    // Format only the selected text
                    const formatted = formatSqlWithStyle(selectedText, sqlDialect, styleConfig);
                    if (formatted !== selectedText) {
                        ed.executeEdits('formatSql', [
                            {
                                range: selection,
                                text: formatted,
                                forceMoveMarkers: true,
                            },
                        ]);
                        ed.pushUndoStop();
                    }
                } else {
                    // Format the entire document
                    const formatted = formatSqlWithStyle(fullText, sqlDialect, styleConfig);
                    if (formatted !== fullText) {
                        const fullRange = model.getFullModelRange();
                        const position = ed.getPosition();
                        ed.executeEdits('formatSql', [
                            {
                                range: fullRange,
                                text: formatted,
                                forceMoveMarkers: true,
                            },
                        ]);
                        ed.pushUndoStop();
                        // Restore cursor position (clamped to new content)
                        if (position) {
                            const newLineCount = model.getLineCount();
                            const safePos = {
                                lineNumber: Math.min(position.lineNumber, newLineCount),
                                column: position.column,
                            };
                            ed.setPosition(safePos);
                        }
                    }
                }
            },
        });

        // SQL actions (#1777): expand `*` from the loaded columns, insert missing `;`.
        editor.addAction({
            id: SQL_EDITOR_ACTIONS.expandWildcards,
            label: t('editor.expandWildcards'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.51,
            run: async (ed) => {
                const result = await expandWildcardsInEditor(
                    ed,
                    dialectRef.current,
                    () => formatMetadataRef.current ?? diagnosticsRef.current,
                );
                if (result === 'unchanged') showToast(t('editor.expandWildcardsNothing'));
            },
        });

        editor.addAction({
            id: SQL_EDITOR_ACTIONS.insertSemicolons,
            label: t('editor.insertSemicolons'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.52,
            run: (ed) => {
                const result = insertSemicolonsInEditor(ed, dialectRef.current);
                if (result === 'unchanged') showToast(t('editor.insertSemicolonsNothing'));
            },
        });

        // Qualify bare columns with their table's alias, from the loaded columns.
        editor.addAction({
            id: SQL_EDITOR_ACTIONS.qualifyObjectNames,
            label: t('editor.qualifyObjectNames'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.53,
            run: async (ed) => {
                const result = await qualifyObjectNamesInEditor(
                    ed,
                    dialectRef.current,
                    () => formatMetadataRef.current ?? diagnosticsRef.current,
                );
                if (result === 'unchanged') showToast(t('editor.qualifyObjectNamesNothing'));
            },
        });

        // F2 renames an alias in the current statement through Monaco's rename input.
        const aliasRename = registerAliasRenameProvider(monaco, editor, {
            getDialect: () => dialectRef.current,
            getCapabilities: () => formatMetadataRef.current?.capabilities,
            messages: {
                notAlias: t('editor.renameAliasNotAlias'),
                unsafe: t('editor.renameAliasUnsafe'),
                nameTaken: t('editor.renameAliasNameTaken'),
                invalidName: t('editor.renameAliasInvalidName'),
            },
            notify: showToast,
        });
        editor.onDidDispose(() => aliasRename.dispose());
        hideBuiltInRename(editor);
        editor.addAction({
            id: SQL_EDITOR_ACTIONS.renameAlias,
            label: t('editor.renameAlias'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.54,
            keybindings: [monaco.KeyCode.F2],
            run: (ed) => ed.getAction('editor.action.rename')?.run(),
        });

        // An explicit, undoable repair for hidden characters pasted from rich text.
        editor.addAction({
            id: 'tabularis.removeInvisibleSqlCharacters',
            label: t('editor.removeInvisibleCharacters'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.6,
            run: (ed) => {
                const model = ed.getModel();
                if (!model) return;
                const selections = ed.getSelections() ?? [];
                const selected = selections.filter((range) => !range.isEmpty());
                const selectionOffsets = selected.map((range) => ({
                    start: model.getOffsetAt(range.getStartPosition()),
                    end: model.getOffsetAt(range.getEndPosition()),
                }));
                // Scan the full document so a partial selection cannot hide the
                // quote that starts a string or a quoted identifier.
                const changes = getSqlInvisibleCharacterEdits(model.getValue(), dialectRef.current);
                const edits = changes
                    .filter(
                        ({start, end}) =>
                            selectionOffsets.length === 0 ||
                            selectionOffsets.some(
                                (range) => start >= range.start && end <= range.end,
                            ),
                    )
                    .map(({start, end, text}) => {
                        const from = model.getPositionAt(start);
                        const to = model.getPositionAt(end);
                        return {
                            range: {
                                startLineNumber: from.lineNumber,
                                startColumn: from.column,
                                endLineNumber: to.lineNumber,
                                endColumn: to.column,
                            },
                            text,
                            forceMoveMarkers: false,
                        };
                    });
                if (edits.length === 0) return;
                // Small edits keep the cursor near its original position.
                ed.pushUndoStop();
                ed.executeEdits('removeInvisibleSqlCharacters', edits);
                ed.pushUndoStop();
            },
        });

        // Convert selected values (e.g. a column pasted from a spreadsheet) into
        // a quoted list for IN (...). Shown only when text is selected; every
        // selection is replaced in one edit, so a single undo restores it.
        editor.addAction({
            id: 'tabularis.convertSelectionToSqlList',
            label: t('editor.convertSelectionToSqlList'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.6,
            precondition: 'editorHasSelection',
            run: (ed) => {
                const model = ed.getModel();
                if (!model) return;
                const edits = (ed.getSelections() ?? [])
                    .filter((selection) => !selection.isEmpty())
                    .map((selection) => ({
                        range: selection,
                        text: toSqlList(model.getValueInRange(selection)),
                        forceMoveMarkers: true,
                    }))
                    .filter((edit) => edit.text !== '');
                if (edits.length === 0) return;
                ed.pushUndoStop();
                ed.executeEdits('convertSelectionToSqlList', edits);
                ed.pushUndoStop();
            },
        });

        // Case transforms reuse Monaco's built-in commands, which already
        // handle multi-cursor selections in a single undo step.
        editor.addAction({
            id: 'tabularis.transformToUppercase',
            label: t('editor.transformToUppercase'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.7,
            precondition: 'editorHasSelection',
            run: (ed) => {
                ed.trigger('contextmenu', 'editor.action.transformToUppercase', null);
            },
        });

        editor.addAction({
            id: 'tabularis.transformToLowercase',
            label: t('editor.transformToLowercase'),
            contextMenuGroupId: '1_modification',
            contextMenuOrder: 1.8,
            precondition: 'editorHasSelection',
            run: (ed) => {
                ed.trigger('contextmenu', 'editor.action.transformToLowercase', null);
            },
        });

        // Ctrl+K starts Monaco chords, so leave the unified palette shortcut
        // untouched. Ctrl+Shift+A conflicts with Monaco and must be handled here.
        editor.onKeyDown((e) => {
            if (isTextCompositionKeyEvent(e.browserEvent)) return;

            const togglePalette = togglePaletteRef.current;
            if (
                togglePalette &&
                matchesShortcutRef.current(e.browserEvent, 'command_palette_actions')
            ) {
                e.preventDefault();
                e.stopPropagation();
                togglePalette('actions');
                return;
            }

            if (matchesShortcutRef.current(e.browserEvent, 'trigger_suggestions')) {
                e.preventDefault();
                e.stopPropagation();
                editor.trigger('keyboard', 'editor.action.triggerSuggest', {});
                return;
            }

            const runStatementAndAdvance = onRunStatementAndAdvanceRef.current;
            if (
                runStatementAndAdvance &&
                matchesShortcutRef.current(e.browserEvent, 'run_statement_and_advance')
            ) {
                e.preventDefault();
                e.stopPropagation();
                runStatementAndAdvance();
                return;
            }

            if (
                statementOutlineRef.current &&
                matchesShortcutRef.current(e.browserEvent, 'toggle_statement_outline')
            ) {
                e.preventDefault();
                e.stopPropagation();
                toggleStatementOutlineRef.current();
                return;
            }

            // AltGr reaches the browser as Ctrl+Alt on Windows: leave it to type its character.
            if (bookmarksRef.current && !e.browserEvent.getModifierState?.('AltGraph')) {
                const command = (Object.keys(SQL_BOOKMARK_SHORTCUTS) as SqlBookmarkCommand[]).find(
                    (key) =>
                        matchesShortcutRef.current(e.browserEvent, SQL_BOOKMARK_SHORTCUTS[key]),
                );
                if (command) {
                    e.preventDefault();
                    e.stopPropagation();
                    editor.trigger('keyboard', SQL_BOOKMARK_ACTIONS[command], null);
                    return;
                }
            }

            const zoom = getEditorZoomAction(e.browserEvent, matchesShortcutRef.current);
            if (zoom) {
                e.preventDefault();
                e.stopPropagation();
                const next =
                    zoom === 'reset'
                        ? EDITOR_FONT_SIZE_DEFAULT
                        : stepEditorFontSize(editorFontSizeRef.current, zoom === 'in' ? 1 : -1);
                if (next !== editorFontSizeRef.current) {
                    updateSettingRef.current('editorFontSize', next);
                }
            }
        });

        // Keep block comments reachable after Ctrl+Shift+A is reserved for the
        // palette on Linux, matching Monaco's shortcut on macOS and Windows.
        if (togglePaletteRef.current && isLinux()) {
            editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyA, () =>
                editor.trigger('keyboard', 'editor.action.blockComment', {}),
            );
        }

        // Highlight the statement the cursor is currently inside (no
        // highlight while there's an active selection). Opt-in via the
        // `dialect` prop so consumers that don't pass it are unaffected.
        if (dialectRef.current !== undefined) {
            const decorations = editor.createDecorationsCollection();

            // Only fires the callback when the answer actually changes — cursor
            // selection events arrive on every keystroke and arrow key.
            const notifyRunContext = (hasSelection: boolean, statementCount: number) => {
                const hasSingleSelection = hasSelection && editor.getSelections()?.length === 1;
                const previous = lastRunContextRef.current;
                if (
                    previous &&
                    previous.hasSelection === hasSelection &&
                    previous.hasSingleSelection === hasSingleSelection &&
                    previous.statementCount === statementCount
                ) {
                    return;
                }
                const context = {hasSelection, hasSingleSelection, statementCount};
                lastRunContextRef.current = context;
                onRunContextChangeRef.current?.(context);
            };

            const updateCursorStatementHighlight = () => {
                const model = editor.getModel();
                const selection = editor.getSelection();
                const hasSelection = !!selection && !selection.isEmpty();
                const statements = model ? getStatements(model) : [];
                notifyRunContext(hasSelection, statements.length);

                if (hasSelection) {
                    decorations.clear();
                    return;
                }
                const position = editor.getPosition();
                if (!model || !position) {
                    decorations.clear();
                    return;
                }
                const offset = model.getOffsetAt(position);
                const statement = findStatementAtOffset(statements, offset);
                if (!statement) {
                    decorations.clear();
                    return;
                }
                const startPos = model.getPositionAt(statement.range.start);
                const endPos = model.getPositionAt(statement.range.end);
                decorations.set([
                    {
                        range: new monaco.Range(
                            startPos.lineNumber,
                            startPos.column,
                            endPos.lineNumber,
                            endPos.column,
                        ),
                        options: {className: 'cursor-statement-highlight'},
                    },
                ]);
            };

            editor.onDidChangeCursorSelection(updateCursorStatementHighlight);
            editor.onDidChangeModelContent(updateCursorStatementHighlight);
            refreshRunContextRef.current = updateCursorStatementHighlight;
            updateCursorStatementHighlight();
        }

        // Cursor position and selection size for the status indicator. The
        // listeners belong to the editor, not to a model, so they survive a
        // model replacement (`onDidChangeModel` recomputes against the new one)
        // and are disposed together on unmount. Every event fires the update,
        // but the state only changes when the indicator would read differently.
        if (cursorStatus) {
            const updateCursorStatus = () => {
                const next = getEditorCursorStatus(
                    editor.getModel(),
                    editor.getSelections(),
                    editor.getPosition(),
                );
                setEditorCursorStatus((previous) =>
                    isSameEditorCursorStatus(previous, next) ? previous : next,
                );
            };
            cursorStatusListenersRef.current = [
                editor.onDidChangeCursorSelection(updateCursorStatus),
                editor.onDidChangeModelContent(updateCursorStatus),
                editor.onDidChangeModel(updateCursorStatus),
            ];
            updateCursorStatus();
        }

        // E2E: expose the Monaco editor instance for tauri-wd tests (setValue,
        // getValue). Harmless in production — sets a global nobody reads.
        const w = window as unknown as Record<string, unknown>;
        w.__e2e_editor = editor;
        w.__e2e_monaco = monaco;

        if (onMount) onMount(editor, monaco);
    };

    const monacoElement = (
        <MonacoEditor
            // With the indicator, the wrapper below takes the height instead.
            height={cursorStatus || vimEnabled || statementOutline !== undefined ? '100%' : height}
            defaultLanguage="sql"
            theme={getMonacoThemeId(editorTheme.id)}
            defaultValue={initialValue}
            onChange={handleChange}
            beforeMount={handleBeforeMount}
            onMount={handleEditorMount}
            options={{
                accessibilitySupport: 'auto',
                minimap: {enabled: settings.editorMinimap ?? false},
                fontSize: settings.editorFontSize ?? EDITOR_FONT_SIZE_DEFAULT,
                fontFamily: getFontCSS(settings.editorFontFamily ?? 'JetBrains Mono'),
                lineHeight: settings.editorLineHeight ?? 1.5,
                tabSize: settings.editorTabSize ?? 2,
                wordWrap: (settings.editorWordWrap ?? true) ? 'on' : 'off',
                unicodeHighlight: {
                    invisibleCharacters: settings.editorHighlightInvisibleCharacters ?? true,
                    ambiguousCharacters: settings.editorHighlightInvisibleCharacters ?? true,
                    nonBasicASCII: false,
                },
                renderControlCharacters: settings.editorHighlightInvisibleCharacters ?? true,
                renderWhitespace: settings.editorRenderWhitespace ?? 'selection',
                lineNumbers: (settings.editorShowLineNumbers ?? true) ? 'on' : 'off',
                glyphMargin: statementRunButtons,
                folding: true,
                showFoldingControls: 'always',
                padding: {top: 16, bottom: 32},
                scrollBeyondLastLine: false,
                overviewRulerLanes: 0,
                hideCursorInOverviewRuler: true,
                overviewRulerBorder: false,
                scrollbar: {
                    vertical: 'auto',
                    horizontal: 'auto',
                    verticalScrollbarSize: 8,
                    horizontalScrollbarSize: 8,
                },
                acceptSuggestionOnEnter:
                    (settings.editorAcceptSuggestionOnEnter ?? true) ? 'smart' : 'off',
                inlineSuggest: {
                    enabled: Boolean(
                        inlineCompletion &&
                        settings.aiEnabled &&
                        settings.aiInlineCompletionEnabled,
                    ),
                    suppressSuggestions: false,
                },
                multiCursorModifier: 'ctrlCmd',
                automaticLayout: true,
                ...options,
            }}
        />
    );

    if (!cursorStatus && !vimEnabled && statementOutline === undefined) return monacoElement;

    return (
        <div className="flex min-h-0 w-full flex-col" style={{height}}>
            <div className="relative min-h-0 w-full flex-1">
                {monacoElement}
                {cursorStatus && editorCursorStatus && (
                    <SqlEditorCursorStatus status={editorCursorStatus} />
                )}
                {statementOutline && outline && (
                    <SqlStatementOutline
                        entries={outline.entries}
                        currentIndex={outline.currentIndex}
                        onSelect={goToOutlineEntry}
                        onClose={closeStatementOutline}
                    />
                )}
            </div>
            {vimEnabled && (
                <div
                    ref={setVimStatusNode}
                    role="status"
                    data-testid="vim-status-line"
                    style={{height: VIM_STATUS_LINE_HEIGHT}}
                    className="shrink-0 select-none overflow-hidden border-t border-default px-2 py-0.5 font-mono text-xs whitespace-nowrap text-muted [&_input]:bg-transparent [&_input]:text-primary [&_input]:font-mono [&_input]:text-xs [&_input]:border-0 [&_input]:outline-none"
                />
            )}
        </div>
    );
};

export const SqlEditorWrapper = React.memo((props: SqlEditorWrapperProps) => {
    // Use editorKey to control when component remounts (only on tab switch)
    return (
        <SqlEditorInternal
            key={props.editorKey || 'default'}
            editorKey={props.editorKey || 'default'}
            {...props}
        />
    );
});
