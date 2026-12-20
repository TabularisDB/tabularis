import type {editor} from 'monaco-editor';
import {describe, expect, it, vi} from 'vitest';
import {
    buildSqlEditPrompt,
    captureSqlSelection,
    isCurrentSqlSelection,
    replaceSqlSelection,
    sqlEditResponse,
} from '@/utils/aiSqlEdit';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';

function fixture(sql = '  SELECT 1;\r\n') {
    const range = {startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 1};
    const model = {
        getVersionId: vi.fn(() => 1),
        getValueInRange: vi.fn(() => sql),
        isDisposed: vi.fn(() => false),
    };
    const code = {
        getModel: vi.fn(() => model),
        getRawOptions: vi.fn(() => ({readOnly: false})),
        getSelections: vi.fn(() => [range]),
        pushUndoStop: vi.fn(),
        executeEdits: vi.fn(() => true),
    };
    const capture = () =>
        captureSqlSelection(code as unknown as editor.IStandaloneCodeEditor, 'scope');
    return {code, model, range, capture};
}

describe('AI SQL editing', () => {
    it('replaces only the captured range and preserves whitespace and literal dollar signs', () => {
        const {code, range, capture} = fixture();
        const selection = capture()!;
        code.getSelections.mockReturnValue([]);
        expect(replaceSqlSelection(selection, "SELECT '$&', $$x$$;")).toBe(true);
        expect(code.executeEdits).toHaveBeenCalledWith('ai.editSelection', [
            {range, text: "  SELECT '$&', $$x$$;\r\n", forceMoveMarkers: true},
        ]);
        expect(code.pushUndoStop).toHaveBeenCalledTimes(2);
    });

    it('rejects empty, ambiguous and read-only input', () => {
        const {code, range, capture} = fixture();
        expect(captureSqlSelection(undefined, 'scope')).toBeNull();
        expect(fixture(' \t\n').capture()).toBeNull();
        expect(replaceSqlSelection(capture()!, ' ')).toBe(false);
        code.getSelections.mockReturnValueOnce([range, range]);
        expect(capture()).toBeNull();
        code.getRawOptions.mockReturnValue({readOnly: true});
        expect(capture()).toBeNull();
        expect(code.executeEdits).not.toHaveBeenCalled();
    });

    it('refuses to modify a changed, replaced, disposed or newly read-only model', () => {
        const {code, model, capture} = fixture();
        const selection = capture()!;
        expect(isCurrentSqlSelection(selection)).toBe(true);
        model.getVersionId.mockReturnValueOnce(2);
        expect(replaceSqlSelection(selection, 'DELETE FROM users')).toBe(false);
        code.getModel.mockReturnValueOnce({...model});
        expect(replaceSqlSelection(selection, 'SELECT 2')).toBe(false);
        model.isDisposed.mockReturnValueOnce(true);
        expect(replaceSqlSelection(selection, 'SELECT 3')).toBe(false);
        code.getRawOptions.mockReturnValue({readOnly: true});
        expect(replaceSqlSelection(selection, 'SELECT 4')).toBe(false);
        expect(code.executeEdits).not.toHaveBeenCalled();
    });

    it('provides the plugin dialect and requested change for SQL fragments', () => {
        const syntax = resolveSqlSyntax({sql_dialect: 'mssql'});
        const prompt = buildSqlEditPrompt('ORDER BY [name]', 'Reverse the sort', syntax.dialect!);
        expect(prompt).toContain('mssql');
        expect(prompt).toContain('ORDER BY [name]');
        expect(prompt).toContain('Reverse the sort');
    });

    it('unwraps a single fenced response and rejects whitespace-only suggestions', () => {
        expect(sqlEditResponse('```SQL\r\nSELECT 2;\r\n```')).toBe('SELECT 2;');
        expect(sqlEditResponse("SELECT '```'")).toBe("SELECT '```'");
        expect(sqlEditResponse('```sql\n\n```')).toBe('');
        expect(sqlEditResponse('   ')).toBe('');
    });
});
