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

    it('unwraps a fence with a dialect tag', () => {
        expect(sqlEditResponse('```postgresql\nSELECT 1;\n```')).toBe('SELECT 1;');
        expect(sqlEditResponse('```mysql\nSELECT 1;\n```')).toBe('SELECT 1;');
        expect(sqlEditResponse('```tsql\r\nSELECT 1;\r\n```')).toBe('SELECT 1;');
        expect(sqlEditResponse('~~~sql\nSELECT 1;\n~~~')).toBe('SELECT 1;');
    });

    it('drops the prose around a single fenced block', () => {
        expect(sqlEditResponse('Here is the SQL:\n```sql\nSELECT 1;\n```')).toBe('SELECT 1;');
        expect(sqlEditResponse('```sql\nSELECT 1;\n```\nThis adds a filter.')).toBe('SELECT 1;');
        expect(sqlEditResponse('Sure.\n\n```\nSELECT 1;\n```\n\nIt has one row.')).toBe(
            'SELECT 1;',
        );
    });

    it('joins the SQL of several fenced blocks without the fence lines', () => {
        expect(sqlEditResponse('```sql\nSELECT 1;\n```\n```sql\nSELECT 2;\n```')).toBe(
            'SELECT 1;\n\nSELECT 2;',
        );
        expect(
            sqlEditResponse('First:\n```sql\nSELECT 1;\n```\nSecond:\n```sql\nSELECT 2;\n```'),
        ).toBe('SELECT 1;\n\nSELECT 2;');
    });

    it('unwraps a fenced block on one line', () => {
        expect(sqlEditResponse('```sql SELECT 1```')).toBe('SELECT 1');
        expect(sqlEditResponse('```SELECT 1;```')).toBe('SELECT 1;');
    });

    it('keeps the SQL when the reply stops before the closing fence', () => {
        expect(sqlEditResponse('```sql\nSELECT 1\nFROM orders')).toBe('SELECT 1\nFROM orders');
    });

    it('keeps the lines and the backticks inside the SQL', () => {
        expect(sqlEditResponse('```sql\nSELECT `id`,\n  `name`\nFROM `orders`;\n```')).toBe(
            'SELECT `id`,\n  `name`\nFROM `orders`;',
        );
        expect(sqlEditResponse("```sql\nSELECT '```' AS fence;\n```")).toBe(
            "SELECT '```' AS fence;",
        );
        expect(sqlEditResponse('SELECT 1;\nSELECT 2;')).toBe('SELECT 1;\nSELECT 2;');
        expect(sqlEditResponse('Just run SELECT 1; for me.')).toBe('Just run SELECT 1; for me.');
    });
});
