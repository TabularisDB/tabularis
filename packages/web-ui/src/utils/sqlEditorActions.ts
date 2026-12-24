import type * as Monaco from 'monaco-editor';
import type {DriverCapabilities} from '@/types/plugins';
import {findWildcardEdits, findWildcardTables} from './sqlActions/expandWildcards';
import {findQualifyEdits, findQualifyTables} from './sqlActions/qualifyColumns';
import {findRenameEdits, findRenameTarget, type RenameRejection} from './sqlActions/renameAlias';
import {loadTableColumns} from './sqlActions/tableColumns';
import type {SqlTextEdit, TextRange} from './sqlActions/textEdits';
import type {RelationRequest, RelationResolver} from './sqlDiagnostics';
import {findMissingSemicolons, type SqlFormatContext} from './sqlFormatStyles';
import type {DialectInput} from './sqlSplitter';

/** Monaco action ids of the SQL actions (#1777); the palette and the toolbar run these. */
export const SQL_EDITOR_ACTIONS = {
    expandWildcards: 'tabularis.expandWildcards',
    insertSemicolons: 'tabularis.insertSemicolons',
    qualifyObjectNames: 'tabularis.qualifyObjectNames',
    renameAlias: 'tabularis.renameAlias',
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

// More tables than this in one action would turn a click into a burst of metadata requests.
const MAX_ACTION_TABLES = 25;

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

function toMonacoRange(model: Monaco.editor.ITextModel, {start, end}: TextRange): Monaco.IRange {
    const from = model.getPositionAt(start);
    const to = model.getPositionAt(end);
    return {
        startLineNumber: from.lineNumber,
        startColumn: from.column,
        endLineNumber: to.lineNumber,
        endColumn: to.column,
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
    const monacoEdits = edits.map((edit) => ({range: toMonacoRange(model, edit), text: edit.text}));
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

/** How a metadata action finds the tables it needs and the edits it makes. */
interface MetadataAction {
    id: SqlEditorActionId;
    findTables: (
        sql: string,
        dialect: DialectInput,
        capabilities: DriverCapabilities | null,
        range?: TextRange,
    ) => RelationRequest[];
    findEdits: (
        sql: string,
        context: SqlFormatContext,
        dialect: DialectInput,
        options: {range?: TextRange},
    ) => SqlTextEdit[];
    /** Loads only the columns `SELECT *` returns (no MySQL INVISIBLE columns). */
    starColumns?: boolean;
}

/**
 * Loads the columns a metadata action needs, then applies its edits to the
 * selection (or the whole text). Does nothing without metadata, and drops the
 * result when the text or the connection changed while the columns loaded.
 */
async function runMetadataAction(
    editor: Editor,
    dialect: DialectInput,
    getMetadata: () => SqlActionMetadata | undefined,
    action: MetadataAction,
): Promise<SqlActionResult> {
    const model = editor.getModel();
    if (!model) return 'cancelled';
    const metadata = getMetadata();
    if (!metadata) return 'unchanged';
    const text = model.getValue();
    const versionId = model.getVersionId();
    const range = getSelectedRange(editor, model);
    const capabilities = metadata.capabilities ?? null;
    const tables = action.findTables(text, dialect, capabilities, range);
    if (tables.length === 0) return 'unchanged';
    const tableColumns = await loadTableColumns(
        metadata.resolveRelation,
        tables.slice(0, MAX_ACTION_TABLES),
        {starColumns: action.starColumns},
    );
    const stale =
        model.isDisposed() ||
        model.getVersionId() !== versionId ||
        getMetadata()?.contextKey !== metadata.contextKey;
    if (stale) return 'cancelled';
    const edits = action.findEdits(text, {tableColumns, capabilities}, dialect, {range});
    return applyEdits(editor, model, edits, action.id);
}

/** Replaces `*` and `t.*` in the selection (or the whole text) with column lists. */
export function expandWildcardsInEditor(
    editor: Editor,
    dialect: DialectInput,
    getMetadata: () => SqlActionMetadata | undefined,
): Promise<SqlActionResult> {
    return runMetadataAction(editor, dialect, getMetadata, {
        id: SQL_EDITOR_ACTIONS.expandWildcards,
        findTables: findWildcardTables,
        findEdits: findWildcardEdits,
        starColumns: true,
    });
}

/** Prefixes bare column names in the selection (or the whole text) with their table's alias. */
export function qualifyObjectNamesInEditor(
    editor: Editor,
    dialect: DialectInput,
    getMetadata: () => SqlActionMetadata | undefined,
): Promise<SqlActionResult> {
    return runMetadataAction(editor, dialect, getMetadata, {
        id: SQL_EDITOR_ACTIONS.qualifyObjectNames,
        findTables: findQualifyTables,
        findEdits: findQualifyEdits,
    });
}

/**
 * Drops Monaco's "Rename Symbol" from the F1 palette: "Rename alias" runs the
 * same rename under its own name, so the palette would list it twice.
 */
export function hideBuiltInRename(editor: Pick<Editor, 'getSupportedActions'>): void {
    if (typeof editor.getSupportedActions !== 'function') return;
    const getSupportedActions = editor.getSupportedActions.bind(editor);
    editor.getSupportedActions = () =>
        getSupportedActions().filter((action) => action.id !== 'editor.action.rename');
}

interface AliasRenameOptions {
    getDialect: () => DialectInput;
    getCapabilities: () => DriverCapabilities | null | undefined;
    /** The message shown for each reason a rename is refused. */
    messages: Record<RenameRejection, string>;
    /** Shows a refused new name; standalone Monaco only logs that rejectReason. */
    notify: (message: string) => void;
}

/**
 * Lets Monaco's rename (F2) rename the table alias, column alias or CTE name
 * under the cursor in the current statement. Answers only for `editor`'s model.
 */
export function registerAliasRenameProvider(
    monaco: Pick<typeof Monaco, 'languages'>,
    editor: Pick<Editor, 'getModel'>,
    {getDialect, getCapabilities, messages, notify}: AliasRenameOptions,
): Monaco.IDisposable {
    const context = () => ({capabilities: getCapabilities() ?? null});
    return monaco.languages.registerRenameProvider('sql', {
        resolveRenameLocation: (model, position) => {
            if (model !== editor.getModel()) return null;
            const offset = model.getOffsetAt(position);
            const lookup = findRenameTarget(model.getValue(), offset, getDialect(), context());
            if ('rejection' in lookup) {
                const range = toMonacoRange(model, {start: offset, end: offset});
                return {range, text: '', rejectReason: messages[lookup.rejection]};
            }
            return {range: toMonacoRange(model, lookup.target.range), text: lookup.target.name};
        },
        provideRenameEdits: (model, position, newName) => {
            if (model !== editor.getModel()) return null;
            const offset = model.getOffsetAt(position);
            const sql = model.getValue();
            const result = findRenameEdits(sql, offset, newName, getDialect(), context());
            if ('rejection' in result) {
                notify(messages[result.rejection]);
                return {edits: [], rejectReason: messages[result.rejection]};
            }
            const versionId = model.getVersionId();
            return {
                edits: result.edits.map((edit) => ({
                    resource: model.uri,
                    versionId,
                    textEdit: {range: toMonacoRange(model, edit), text: edit.text},
                })),
            };
        },
    });
}

/** Runs a SQL action from outside the editor (palette, toolbar) and hands focus back to it. */
export function runSqlEditorAction(
    editor: Pick<Monaco.editor.IStandaloneCodeEditor, 'focus' | 'getAction'> | undefined,
    actionId: SqlEditorActionId,
): void {
    editor?.focus();
    void editor?.getAction(actionId)?.run();
}
