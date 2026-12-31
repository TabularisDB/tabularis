import type * as Monaco from 'monaco-editor';
import {beforeAll, describe, expect, it, vi} from 'vitest';
import {
    captureSqlSelection,
    isCurrentSqlSelection,
    matchTerminator,
    replaceSqlSelection,
    schemaReferences,
    selectedStatementContext,
    sqlEditBlocks,
    sqlEditProposal,
    sqlEditReferences,
    trackSqlSelection,
} from '@/utils/aiSqlEdit';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';

// The real text model, so the selection follows edits exactly as in the editor.
// Loading it can take well over the default hook timeout when the whole suite runs.
vi.unmock('monaco-editor');
let monaco: typeof Monaco;
beforeAll(async () => {
    monaco =
        (await import('monaco-editor/esm/vs/editor/editor.api.js')) as unknown as typeof Monaco;
}, 60_000);

const postgres = resolveSqlSyntax({sql_dialect: 'postgres'});

/** An editor over `script`, with the text between the two `|` selected. */
function fixture(script: string) {
    const [before, sql, after] = script.split('|');
    const model = monaco.editor.createModel(before + sql + after, 'sql');
    const range = monaco.Range.fromPositions(
        model.getPositionAt(before.length),
        model.getPositionAt(before.length + sql.length),
    );
    const readOnly = {readOnly: false};
    const code = {
        getModel: vi.fn(() => model),
        getRawOptions: () => readOnly,
        getSelections: vi.fn(() => [range]),
        pushUndoStop: vi.fn(() => model.pushStackElement()),
        revealRangeInCenterIfOutsideViewport: vi.fn(),
        executeEdits: vi.fn(
            (_source: string, edits: Monaco.editor.IIdentifiedSingleEditOperation[]) => {
                model.pushEditOperations([], edits, () => null);
                return true;
            },
        ),
        createDecorationsCollection: () => {
            let ids: string[] = [];
            return {
                set: (next: Monaco.editor.IModelDeltaDecoration[]) =>
                    (ids = model.deltaDecorations(ids, next)),
                clear: () => (ids = model.deltaDecorations(ids, [])),
                getRange: (index: number) =>
                    ids[index] ? model.getDecorationRange(ids[index]) : null,
            };
        },
    };
    const editor = code as unknown as Monaco.editor.IStandaloneCodeEditor;
    const capture = () => {
        const selection = captureSqlSelection(editor, 'scope');
        if (selection) trackSqlSelection(selection);
        return selection;
    };
    const type = (offset: number, length: number, text: string) =>
        model.pushEditOperations(
            [],
            [
                {
                    range: monaco.Range.fromPositions(
                        model.getPositionAt(offset),
                        model.getPositionAt(offset + length),
                    ),
                    text,
                },
            ],
            () => null,
        );
    return {editor, code, model, range, readOnly, capture, type};
}

describe('AI SQL editing', () => {
    it('keeps the following statement outside a proposed line comment and undoes in one step', async () => {
        const {capture, model} = fixture('|SELECT 1;|SELECT 9;');
        const selection = capture()!;
        const next = sqlEditProposal(selection, 'SELECT 2; -- changed', postgres)!;
        expect(next.options[0]).toBe('SELECT 2; -- changed\n');
        expect(replaceSqlSelection(selection, next.options[0], postgres)).toBe(true);
        expect(model.getValue()).toBe('SELECT 2; -- changed\nSELECT 9;');
        await model.undo();
        expect(model.getValue()).toBe('SELECT 1;SELECT 9;');
    });

    it('rechecks the surrounding SQL when applying a suggestion', () => {
        const {capture, model, type} = fixture('|SELECT 1|');
        const selection = capture()!;
        const next = sqlEditProposal(selection, 'SELECT 2;', postgres)!;
        type(model.getValueLength(), 0, ' + 1');
        expect(replaceSqlSelection(selection, next.options[0], postgres)).toBe(true);
        expect(model.getValue()).toBe('SELECT 2 + 1');
    });
    it('sends the surrounding statement for a question about a fragment', () => {
        const {capture} = fixture(
            'SELECT unrelated; SELECT o.id FROM orders o |JOIN items i ON i.order_id = o.id|; SELECT private_data;',
        );
        const context = selectedStatementContext(capture()!, postgres);
        expect(context).toContain('SELECT o.id FROM orders o JOIN items');
        expect(context).not.toMatch(/unrelated|private_data/);
    });

    it('replaces only the captured range and preserves whitespace and literal dollar signs', () => {
        const {code, model, capture} = fixture('SELECT 0;\r\n|  SELECT 1;\r\n|SELECT 9;');
        const selection = capture()!;
        code.getSelections.mockReturnValue([]);
        expect(replaceSqlSelection(selection, "SELECT '$&', $$x$$;")).toBe(true);
        expect(model.getValue()).toBe("SELECT 0;\r\n  SELECT '$&', $$x$$;\r\nSELECT 9;");
        expect(code.pushUndoStop).toHaveBeenCalledTimes(2);
    });

    it('rejects empty, ambiguous and read-only input', () => {
        const {code, range, readOnly, capture} = fixture('|SELECT 1|');
        expect(captureSqlSelection(undefined, 'scope')).toBeNull();
        expect(fixture('SELECT 1;| \t\n|').capture()).toBeNull();
        expect(replaceSqlSelection(capture()!, ' ')).toBe(false);
        code.getSelections.mockReturnValueOnce([range, range]);
        expect(capture()).toBeNull();
        readOnly.readOnly = true;
        expect(capture()).toBeNull();
        expect(code.executeEdits).not.toHaveBeenCalled();
    });

    it('follows the selected SQL while the rest of the console changes', () => {
        const {model, capture, type} = fixture('SELECT 0;\n|SELECT 1|;\nSELECT 9;');
        const selection = capture()!;
        type(0, 0, '-- a new first line\n');
        type(model.getValueLength(), 0, '\nSELECT 10;');
        // Typing at either edge stays outside the target.
        type(model.getValue().indexOf('SELECT 1;'), 0, '/* a */ ');
        expect(isCurrentSqlSelection(selection)).toBe(true);
        expect(replaceSqlSelection(selection, 'SELECT 2')).toBe(true);
        expect(model.getValue()).toBe(
            '-- a new first line\nSELECT 0;\n/* a */ SELECT 2;\nSELECT 9;\nSELECT 10;',
        );
    });

    it('refuses a selection whose own SQL changed until the change is undone', () => {
        const {model, capture, type} = fixture('SELECT 0;\n|SELECT 1|;');
        const selection = capture()!;
        type(17, 1, '7');
        expect(isCurrentSqlSelection(selection)).toBe(false);
        expect(replaceSqlSelection(selection, 'SELECT 2')).toBe(false);
        expect(model.getValue()).toBe('SELECT 0;\nSELECT 7;');
        type(17, 1, '1');
        expect(isCurrentSqlSelection(selection)).toBe(true);
        type(10, 8, '');
        expect(isCurrentSqlSelection(selection)).toBe(false);
    });

    it('refuses a replaced, disposed, untracked or newly read-only model', () => {
        const {code, model, readOnly, capture} = fixture('|SELECT 1|');
        const selection = capture()!;
        code.getModel.mockReturnValueOnce({...model} as typeof model);
        expect(replaceSqlSelection(selection, 'SELECT 2')).toBe(false);
        readOnly.readOnly = true;
        expect(replaceSqlSelection(selection, 'SELECT 3')).toBe(false);
        readOnly.readOnly = false;
        trackSqlSelection(selection)();
        expect(replaceSqlSelection(selection, 'SELECT 4')).toBe(false);
        trackSqlSelection(selection);
        expect(isCurrentSqlSelection(selection)).toBe(true);
        model.dispose();
        expect(replaceSqlSelection(selection, 'SELECT 5')).toBe(false);
        expect(code.executeEdits).not.toHaveBeenCalled();
    });
});

describe('matchTerminator', () => {
    const match = (script: string, sql: string, syntax = postgres) =>
        matchTerminator(fixture(script).capture()!, sql, syntax);

    it('drops a terminator the selection leaves outside', () => {
        expect(match('|SELECT 1|;\nSELECT 9;', 'SELECT 2;')).toBe('SELECT 2');
        expect(match('|SELECT 1| -- one\n;', 'SELECT 2;\n')).toBe('SELECT 2');
        expect(match('SELECT * FROM (|SELECT 1|) t;', 'SELECT 2;')).toBe('SELECT 2');
        expect(match('SELECT * FROM t |WHERE a = 1| ORDER BY a', 'WHERE a = 2;')).toBe(
            'WHERE a = 2',
        );
        expect(match('|SELECT 1|;', 'SELECT 2; -- changed')).toBe('SELECT 2');
        expect(match('|SELECT 1|;', 'SELECT 2; SELECT 3;')).toBe('SELECT 2; SELECT 3');
    });

    it('restores a terminator the reply left out', () => {
        expect(match('|SELECT 1;|\nSELECT 9;', 'SELECT 2')).toBe('SELECT 2;');
        expect(match('|SELECT 1;\n|SELECT 9;', 'SELECT 2 -- two')).toBe('SELECT 2 -- two\n;');
    });

    it('keeps the reply when the terminator agrees or does no harm', () => {
        expect(match('|SELECT 1;|', 'SELECT 2; -- changed')).toBe('SELECT 2; -- changed');
        expect(match('|SELECT 1|;', "SELECT ';'")).toBe("SELECT ';'");
        expect(match('|SELECT 1|', 'SELECT 2;')).toBe('SELECT 2;');
        const mssql = resolveSqlSyntax({sql_dialect: 'mssql'});
        expect(match('|SELECT 1|\nGO\nSELECT 9', 'SELECT 2;', mssql)).toBe('SELECT 2;');
        const oracle = resolveSqlSyntax({sql_dialect: 'oracle'});
        expect(match('|SELECT 1 FROM dual|\n/\n', 'BEGIN NULL; END;', oracle)).toBe(
            'BEGIN NULL; END;',
        );
    });
});

describe('schemaReferences', () => {
    it('unescapes backticks and brackets in qualified names', () => {
        expect(schemaReferences(['`s`.`x``y` [dbo].[x]]y]'])).toEqual(
            expect.arrayContaining([
                {schema: 's', name: 'x`y'},
                {schema: 'dbo', name: 'x]y'},
            ]),
        );
    });
    it('finds plain, quoted and qualified names once', () => {
        expect(
            schemaReferences(['FROM sales."Order ""Lines""" l JOIN `a b` JOIN [dbo].[x y]']),
        ).toEqual(
            expect.arrayContaining([
                {name: 'sales'},
                {schema: 'sales', name: 'Order "Lines"'},
                {name: 'a b'},
                {schema: 'dbo', name: 'x y'},
            ]),
        );
        expect(schemaReferences(['orders, Orders', 'ORDERS'])).toEqual([{name: 'orders'}]);
        expect(schemaReferences(['größe', '1 + 2'])).toEqual([{name: 'größe'}]);
    });

    it('stays bounded on a large script', () => {
        const script = Array.from({length: 5000}, (_, index) => `t${index}`).join(', ');
        expect(schemaReferences([script])).toHaveLength(1000);
    });

    it('reads the statement around a fragment, the instruction and no other statement', () => {
        const {capture} = fixture(
            'SELECT * FROM hidden;\nWITH c AS (SELECT * FROM orders)\nSELECT * FROM c |WHERE id = 1|;\nTABLE last;',
        );
        const names = sqlEditReferences(capture()!, postgres, 'Join customers').map(
            ({name}) => name,
        );
        expect(names).toEqual(expect.arrayContaining(['orders', 'id', 'customers']));
        expect(names).not.toContain('hidden');
        expect(names).not.toContain('last');
    });
});

describe('sqlEditBlocks', () => {
    it('accepts longer closing markers and ignores SQL notation in prose', () => {
        expect(sqlEditBlocks('~~~sql SELECT 1~~~~')).toEqual(['SELECT 1']);
        expect(
            sqlEditBlocks('Remove the unmatched /* from the query:\n~~~sql\nSELECT 1;\n~~~'),
        ).toEqual(['SELECT 1;']);
        expect(sqlEditBlocks('Remove the unmatched $$:\n~~~sql\nSELECT 1;\n~~~')).toEqual([
            'SELECT 1;',
        ]);
        const raw = "SELECT E'it\\'s:\n~~~sql\nexample\n~~~\n';";
        expect(sqlEditBlocks(raw)).toEqual([raw]);
    });
    it('unwraps a single fenced response and rejects whitespace-only suggestions', () => {
        expect(sqlEditBlocks('```SQL\r\nSELECT 2;\r\n```')).toEqual(['SELECT 2;']);
        expect(sqlEditBlocks("SELECT '```'")).toEqual(["SELECT '```'"]);
        expect(sqlEditBlocks('```sql\n\n```')).toEqual([]);
        expect(sqlEditBlocks('   ')).toEqual([]);
    });

    it('unwraps a fence with a dialect tag', () => {
        expect(sqlEditBlocks('```postgresql\nSELECT 1;\n```')).toEqual(['SELECT 1;']);
        expect(sqlEditBlocks('```mysql\nSELECT 1;\n```')).toEqual(['SELECT 1;']);
        expect(sqlEditBlocks('```tsql\r\nSELECT 1;\r\n```')).toEqual(['SELECT 1;']);
        expect(sqlEditBlocks('~~~sql\nSELECT 1;\n~~~')).toEqual(['SELECT 1;']);
    });

    it('drops the prose around a single fenced block', () => {
        expect(sqlEditBlocks('Here is the SQL:\n```sql\nSELECT 1;\n```')).toEqual(['SELECT 1;']);
        expect(sqlEditBlocks('```sql\nSELECT 1;\n```\nThis adds a filter.')).toEqual(['SELECT 1;']);
        expect(sqlEditBlocks('Sure.\n\n```\nSELECT 1;\n```\n\nIt has one row.')).toEqual([
            'SELECT 1;',
        ]);
    });

    it('keeps several fenced blocks apart, without the fence lines', () => {
        expect(
            sqlEditBlocks('First:\n```sql\nSELECT 1;\n```\nSecond:\n```sql\nSELECT 2;\n```'),
        ).toEqual(['SELECT 1;', 'SELECT 2;']);
    });

    it('unwraps a fenced block on one line, with or without a tag', () => {
        expect(sqlEditBlocks('```sql SELECT 1```')).toEqual(['SELECT 1']);
        expect(sqlEditBlocks('```postgresql SELECT 1```')).toEqual(['SELECT 1']);
        expect(sqlEditBlocks('```T-SQL SELECT 1;```')).toEqual(['SELECT 1;']);
        expect(sqlEditBlocks('```duckdb SELECT 1```')).toEqual(['SELECT 1']);
        expect(sqlEditBlocks('```SELECT 1;```')).toEqual(['SELECT 1;']);
        expect(sqlEditBlocks('```with x as (select 1) table x```')).toEqual([
            'with x as (select 1) table x',
        ]);
        expect(sqlEditBlocks('~~~sql SELECT 1~~~')).toEqual(['SELECT 1']);
    });

    it.each([
        'SELECT $$\n~~~\n$$;',
        'SELECT $doc$\n```sql\nSELECT 1;\n```\n$doc$;',
        "INSERT INTO docs VALUES (1, 'It''s:\n```\ncode\n```\n');",
        'SELECT 1 /* example:\n```\ncode\n``` */;',
    ])('keeps a fence line inside a string or comment of an unfenced reply: %j', (reply) => {
        expect(sqlEditBlocks(reply)).toEqual([reply]);
    });

    it('reads an apostrophe in the prose before a fence as prose', () => {
        const fenced = "\n```sql\nSELECT 'a';\n```";
        expect(sqlEditBlocks(`Here's the SQL:${fenced}`)).toEqual(["SELECT 'a';"]);
        expect(sqlEditBlocks(`The users' names don't change:${fenced}`)).toEqual(["SELECT 'a';"]);
    });

    it('keeps the SQL when the reply stops before the closing fence', () => {
        expect(sqlEditBlocks('```sql\nSELECT 1\nFROM orders')).toEqual(['SELECT 1\nFROM orders']);
    });

    it('keeps the lines and the backticks inside the SQL', () => {
        expect(sqlEditBlocks('```sql\nSELECT `id`,\n  `name`\nFROM `orders`;\n```')).toEqual([
            'SELECT `id`,\n  `name`\nFROM `orders`;',
        ]);
        expect(sqlEditBlocks("```sql\nSELECT '```' AS fence;\n```")).toEqual([
            "SELECT '```' AS fence;",
        ]);
        expect(sqlEditBlocks('SELECT 1;\nSELECT 2;')).toEqual(['SELECT 1;\nSELECT 2;']);
        expect(sqlEditBlocks('Just run SELECT 1; for me.')).toEqual(['Just run SELECT 1; for me.']);
    });
});

describe('sqlEditProposal', () => {
    const propose = (script: string, reply: string) =>
        sqlEditProposal(fixture(script).capture()!, reply, postgres);
    const block = (sql: string) => `\`\`\`sql\n${sql}\n\`\`\``;

    it('offers one block with the terminator of the selection', () => {
        expect(propose('|SELECT 1|;', 'SELECT 2;')).toEqual({options: ['SELECT 2'], choice: 0});
        expect(propose('|SELECT 1|;', block(''))).toBeNull();
    });

    it.each([
        ["'a  b'", "'a b'"],
        ["'a;b'", "'a b'"],
    ])('preserves a change from %s to %s', (before, after) => {
        const reply =
            'Before:\n' + block('SELECT ' + before) + '\nAfter:\n' + block('SELECT ' + after);
        expect(propose('|SELECT ' + before + ';|', reply)?.options).toEqual([
            'SELECT ' + after + ';',
        ]);
    });

    it('retains the original with a separate index and terminates intermediate statements', () => {
        const reply = block('SELECT * FROM a') + '\n' + block('CREATE INDEX i ON a (b)');
        expect(propose('|SELECT * FROM a;|', reply)?.options.at(-1)).toBe(
            'SELECT * FROM a;\n\nCREATE INDEX i ON a (b);',
        );
        const script = block('SELECT 3') + '\n' + block('SELECT 4');
        const next = propose('|SELECT 1; SELECT 2;|', script)!;
        expect(next.options[next.choice]).toBe('SELECT 3;\n\nSELECT 4;');
    });

    it('leaves out a block that only repeats the selected SQL', () => {
        const reply = `Before:\n${block('DELETE  FROM a;')}\nAfter:\n${block('DELETE FROM a WHERE id = 1;')}`;
        expect(propose('|DELETE FROM a;|', reply)).toEqual({
            options: ['DELETE FROM a WHERE id = 1;'],
            choice: 0,
        });
        expect(propose('|SELECT 1;|', `${block('SELECT 1;')}\n${block('SELECT 1')}`)).toEqual({
            options: ['SELECT 1;'],
            choice: 0,
        });
    });

    it('starts from the first of several blocks and also offers all of them', () => {
        const reply = `${block('SELECT 2;')}\nIndex:\n${block('CREATE INDEX i ON a (b);')}`;
        expect(propose('|SELECT 1|;', reply)).toEqual({
            options: [
                'SELECT 2',
                'CREATE INDEX i ON a (b)',
                'SELECT 2;\n\nCREATE INDEX i ON a (b)',
            ],
            choice: 0,
        });
    });

    it('starts from all blocks when the selection is a script', () => {
        const reply = `${block('SELECT 3;')}\n${block('SELECT 4;')}`;
        expect(propose('|SELECT 1;\nSELECT 2;|', reply)).toEqual({
            options: ['SELECT 3;', 'SELECT 4;', 'SELECT 3;\n\nSELECT 4;'],
            choice: 2,
        });
    });
});
