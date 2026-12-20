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

export function sqlEditResponse(response: string): string {
    const text = response.trim();
    const fenced = /^```(?:sql)?[ \t]*\r?\n([\s\S]*?)```$/i.exec(text);
    return (fenced?.[1] ?? text).trim();
}
