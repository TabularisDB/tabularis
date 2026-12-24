import type * as Monaco from 'monaco-editor';
import type {DriverCapabilities} from '@/types/plugins';
import {findWildcardEdits, findWildcardTables} from './sqlActions/expandWildcards';
import {loadTableColumns} from './sqlActions/tableColumns';
import type {SqlTextEdit, TextRange} from './sqlActions/textEdits';
import type {RelationResolver} from './sqlDiagnostics';
import {findMissingSemicolons} from './sqlFormatStyles';
import type {DialectInput} from './sqlSplitter';

/** Monaco action ids of the SQL actions (#1777); the palette and the toolbar run these. */
export const SQL_EDITOR_ACTIONS = {
    expandWildcards: 'tabularis.expandWildcards',
    insertSemicolons: 'tabularis.insertSemicolons',
} as const;

export type SqlEditorActionId = (typeof SQL_EDITOR_ACTIONS)[keyof typeof SQL_EDITOR_ACTIONS];

/** `unchanged`: nothing to do. `cancelled`: no model, a refused edit, or stale columns. */
export type SqlActionResult = 'changed' | 'unchanged' | 'cancelled';

/** Where column lists come from; the editor's format metadata fits it. */
export interface SqlActionMetadata {
    contextKey: string;
    resolveRelation: RelationResolver;
    capabilities?: DriverCapabilities | null;
}

// More tables than this in one expand would turn a click into a burst of metadata requests.
const MAX_EXPAND_TABLES = 25;

type Editor = Monaco.editor.ICodeEditor;

/** The selected range in string offsets, or undefined for the whole text. */
function getSelectedRange(editor: Editor, model: Monaco.editor.ITextModel): TextRange | undefined {
    const selection = editor.getSelection();
    if (!selection || selection.isEmpty()) return undefined;
    return {
        start: model.getOffsetAt(selection.getStartPosition()),
        end: model.getOffsetAt(selection.getEndPosition()),
    };
}

/** Applies offset edits as one undo step. */
function applyEdits(
    editor: Editor,
    model: Monaco.editor.ITextModel,
    edits: readonly SqlTextEdit[],
    source: string,
): SqlActionResult {
    if (edits.length === 0) return 'unchanged';
    const monacoEdits = edits.map(({start, end, text}) => {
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
        };
    });
    editor.pushUndoStop();
    const applied = editor.executeEdits(source, monacoEdits);
    editor.pushUndoStop();
    return applied ? 'changed' : 'cancelled';
}

/**
 * Adds a `;` where the statement splitter ends a statement that has none (the
 * formatter's rule), in the selection or in the whole text. Lines the splitter
 * reads as one statement are never split.
 */
export function insertSemicolonsInEditor(editor: Editor, dialect: DialectInput): SqlActionResult {
    const model = editor.getModel();
    if (!model) return 'cancelled';
    const range = getSelectedRange(editor, model);
    const edits = findMissingSemicolons(model.getValue(), dialect)
        .filter((at) => !range || (at >= range.start && at <= range.end))
        .map((at) => ({start: at, end: at, text: ';'}));
    return applyEdits(editor, model, edits, SQL_EDITOR_ACTIONS.insertSemicolons);
}

/**
 * Replaces `*` and `t.*` in the selection (or the whole text) with column
 * lists. Does nothing without metadata, and drops the result when the text or
 * the connection changed while the columns were loading.
 */
export async function expandWildcardsInEditor(
    editor: Editor,
    dialect: DialectInput,
    getMetadata: () => SqlActionMetadata | undefined,
): Promise<SqlActionResult> {
    const model = editor.getModel();
    if (!model) return 'cancelled';
    const metadata = getMetadata();
    if (!metadata) return 'unchanged';
    const text = model.getValue();
    const versionId = model.getVersionId();
    const range = getSelectedRange(editor, model);
    const capabilities = metadata.capabilities ?? null;
    const tables = findWildcardTables(text, dialect, capabilities, range);
    if (tables.length === 0) return 'unchanged';
    const tableColumns = await loadTableColumns(
        metadata.resolveRelation,
        tables.slice(0, MAX_EXPAND_TABLES),
        {starColumns: true},
    );
    const stale =
        model.isDisposed() ||
        model.getVersionId() !== versionId ||
        getMetadata()?.contextKey !== metadata.contextKey;
    if (stale) return 'cancelled';
    const edits = findWildcardEdits(text, {tableColumns, capabilities}, dialect, {range});
    return applyEdits(editor, model, edits, SQL_EDITOR_ACTIONS.expandWildcards);
}

/** Runs a SQL action from outside the editor (palette, toolbar) and hands focus back to it. */
export function runSqlEditorAction(
    editor: Pick<Monaco.editor.IStandaloneCodeEditor, 'focus' | 'getAction'> | undefined,
    actionId: SqlEditorActionId,
): void {
    editor?.focus();
    void editor?.getAction(actionId)?.run();
}
