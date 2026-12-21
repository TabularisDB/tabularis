import type {editor, IRange} from 'monaco-editor';
import {createRequestId} from '@/api/errors';

export interface SqlSelection {
    id: string;
    scope: string;
    editor: editor.IStandaloneCodeEditor;
    model: editor.ITextModel;
    version: number;
    range: IRange;
    sql: string;
}

export function captureSqlSelection(
    codeEditor: editor.IStandaloneCodeEditor | undefined,
    scope: string,
): SqlSelection | null {
    const model = codeEditor?.getModel();
    const selections = codeEditor?.getSelections();
    if (!codeEditor || !model || selections?.length !== 1 || codeEditor.getRawOptions().readOnly) {
        return null;
    }
    const [range] = selections;
    const sql = model.getValueInRange(range);
    if (!sql.trim()) return null;

    return {
        id: createRequestId(),
        scope,
        editor: codeEditor,
        model,
        version: model.getVersionId(),
        range,
        sql,
    };
}

export function isCurrentSqlSelection({editor, model, version}: SqlSelection): boolean {
    return (
        !model.isDisposed() &&
        editor.getModel() === model &&
        model.getVersionId() === version &&
        !editor.getRawOptions().readOnly
    );
}

export function replaceSqlSelection(selection: SqlSelection, sql: string): boolean {
    if (!sql.trim() || !isCurrentSqlSelection(selection)) return false;
    const {editor, range} = selection;
    // Keep indentation and the newline when the user selected whole lines.
    const text = selection.sql.replace(selection.sql.trim(), () => sql.trim());
    editor.pushUndoStop();
    const applied = editor.executeEdits('ai.editSelection', [
        {range, text, forceMoveMarkers: true},
    ]);
    editor.pushUndoStop();
    return applied;
}

export function buildSqlEditPrompt(sql: string, instruction: string, dialect: string): string {
    return [
        `Edit the selected SQL using the ${dialect} dialect. It may be a fragment.`,
        'Return only the replacement SQL, preserving the surrounding syntax and statement delimiters.',
        'Apply the requested change and keep the rest of the SQL intact.',
        '',
        'Selected SQL:',
        sql,
        '',
        'Requested change:',
        instruction,
    ].join('\n');
}

// A fence line: three or more backticks or tildes, then an optional language tag.
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})[ \t]*([\w+#.-]*)[ \t]*\r?$/gm;
// A fenced block on one line, for example "```sql SELECT 1```".
const ONE_LINE_FENCE = /^```(?:sql[ \t]+)?[ \t]*([^\r\n]*?)[ \t]*```$/i;

/**
 * Returns the SQL of a model reply.
 *
 * Models often put the SQL in a Markdown fence, with a dialect tag or with
 * prose around it. The text in the fenced blocks is the SQL. Text outside the
 * blocks is prose and is not returned. A reply with no fence is returned as it is.
 */
export function sqlEditResponse(response: string): string {
    const text = response.trim();
    const oneLine = ONE_LINE_FENCE.exec(text);
    if (oneLine) return oneLine[1];

    const blocks: string[] = [];
    let open: {marker: string; end: number} | null = null;
    for (const line of text.matchAll(FENCE_LINE)) {
        const [raw, marker, tag] = line;
        const start = line.index;
        if (!open) {
            open = {marker, end: start + raw.length};
        } else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && !tag) {
            blocks.push(text.slice(open.end, start));
            open = null;
        }
    }
    // The reply stopped before the closing fence.
    if (open) blocks.push(text.slice(open.end));
    if (!blocks.length) return text;
    return blocks
        .map((block) => block.trim())
        .filter(Boolean)
        .join('\n\n');
}
