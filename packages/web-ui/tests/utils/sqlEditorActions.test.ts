import {describe, expect, it, vi} from 'vitest';
import type * as Monaco from 'monaco-editor';
import {
    expandWildcardsInEditor,
    hideBuiltInRename,
    insertSemicolonsInEditor,
    qualifyObjectNamesInEditor,
    registerAliasRenameProvider,
    runSqlEditorAction,
    SQL_EDITOR_ACTIONS,
    type SqlActionMetadata,
} from '@/utils/sqlEditorActions';

type Position = {lineNumber: number; column: number};

/** A Monaco-like editor over `text`; edits rewrite it, `selection` is in offsets. */
function createEditor(text: string, selection?: {start: number; end: number}, readOnly = false) {
    const state = {text, version: 1, disposed: false};
    const offsetAt = ({lineNumber, column}: Position) => {
        const lines = state.text.split('\n');
        return (
            lines.slice(0, lineNumber - 1).reduce((sum, line) => sum + line.length + 1, 0) +
            column -
            1
        );
    };
    const positionAt = (offset: number): Position => {
        const before = state.text.slice(0, offset).split('\n');
        return {lineNumber: before.length, column: before[before.length - 1].length + 1};
    };
    const model = {
        getValue: () => state.text,
        getVersionId: () => state.version,
        isDisposed: () => state.disposed,
        getOffsetAt: offsetAt,
        getPositionAt: positionAt,
    };
    const steps: string[] = [];
    const editor = {
        getModel: () => model,
        getSelection: () =>
            selection
                ? {
                      isEmpty: () => selection.start === selection.end,
                      getStartPosition: () => positionAt(selection.start),
                      getEndPosition: () => positionAt(selection.end),
                  }
                : null,
        pushUndoStop: () => steps.push('undo-stop'),
        executeEdits: (
            _source: string,
            edits: Array<{
                range: {
                    startLineNumber: number;
                    startColumn: number;
                    endLineNumber: number;
                    endColumn: number;
                };
                text: string;
            }>,
        ) => {
            steps.push('edit');
            // Monaco refuses edits in a read-only editor and returns false.
            if (readOnly) return false;
            const offsets = edits.map(({range, text: value}) => ({
                start: offsetAt({lineNumber: range.startLineNumber, column: range.startColumn}),
                end: offsetAt({lineNumber: range.endLineNumber, column: range.endColumn}),
                value,
            }));
            for (const {start, end, value} of offsets.sort((a, b) => b.start - a.start)) {
                state.text = `${state.text.slice(0, start)}${value}${state.text.slice(end)}`;
            }
            state.version += 1;
            return true;
        },
    };
    return {editor: editor as unknown as Monaco.editor.ICodeEditor, state, steps};
}

const metadata = (columns: Record<string, string[]>): SqlActionMetadata => ({
    contextKey: 'conn-1',
    resolveRelation: async ({name}) =>
        columns[name] ? {status: 'found', columns: columns[name]} : {status: 'unknown'},
});

describe('sqlEditorActions', () => {
    describe('insertSemicolonsInEditor', () => {
        it('ends each statement the splitter sees, in one undo step', () => {
            const {editor, state, steps} = createEditor("SELECT 1\nGO\nSELECT ';' -- x\nGO");
            expect(insertSemicolonsInEditor(editor, 'mssql')).toBe('changed');
            expect(state.text).toBe("SELECT 1;\nGO\nSELECT ';'; -- x\nGO");
            expect(steps).toEqual(['undo-stop', 'edit', 'undo-stop']);
        });

        it('only touches the selection, and does nothing when nothing is missing', () => {
            const sql = 'SELECT 1\nGO\nSELECT 2\nGO';
            const {editor, state} = createEditor(sql, {start: 0, end: 8});
            insertSemicolonsInEditor(editor, 'mssql');
            expect(state.text).toBe('SELECT 1;\nGO\nSELECT 2\nGO');
            const done = createEditor('SELECT 1;');
            expect(insertSemicolonsInEditor(done.editor, 'mysql')).toBe('unchanged');
            expect(done.steps).toEqual([]);
        });

        it('reports a cancel when the editor refuses the edit', () => {
            const {editor, state} = createEditor('SELECT 1', undefined, true);
            expect(insertSemicolonsInEditor(editor, 'mysql')).toBe('cancelled');
            expect(state.text).toBe('SELECT 1');
        });

        it('never splits one statement written over several lines', () => {
            const sql = 'WITH x AS (SELECT 1 AS a)\nINSERT INTO t\nSELECT a FROM x;';
            const {editor, state, steps} = createEditor(sql);
            expect(insertSemicolonsInEditor(editor, 'postgres')).toBe('unchanged');
            expect(state.text).toBe(sql);
            expect(steps).toEqual([]);
        });
    });

    describe('expandWildcardsInEditor', () => {
        it('expands * from the loaded columns', async () => {
            const {editor, state} = createEditor(
                'SELECT * FROM users u JOIN orders o ON o.user_id = u.id',
            );
            const columns = {users: ['id', 'name'], orders: ['id', 'user_id']};
            await expect(
                expandWildcardsInEditor(editor, 'mysql', () => metadata(columns)),
            ).resolves.toBe('changed');
            expect(state.text).toBe(
                'SELECT u.id, u.name, o.id, o.user_id FROM users u JOIN orders o ON o.user_id = u.id',
            );
        });

        it('loads "Users" and users apart (Postgres)', async () => {
            const {editor, state} = createEditor('SELECT * FROM "Users" a JOIN users b ON true');
            const columns = {Users: ['Id'], users: ['id', 'email']};
            await expandWildcardsInEditor(editor, 'postgres', () => metadata(columns));
            expect(state.text).toBe(
                'SELECT a."Id", b.id, b.email FROM "Users" a JOIN users b ON true',
            );
        });

        it('loads an unquoted name as PostgreSQL folds it', async () => {
            const {editor, state} = createEditor('SELECT * FROM Users');
            await expandWildcardsInEditor(editor, 'postgres', () => metadata({users: ['id']}));
            expect(state.text).toBe('SELECT id FROM Users');
        });

        it('does nothing without metadata or columns', async () => {
            const {editor, state, steps} = createEditor('SELECT * FROM users');
            await expect(expandWildcardsInEditor(editor, 'mysql', () => undefined)).resolves.toBe(
                'unchanged',
            );
            await expect(
                expandWildcardsInEditor(editor, 'mysql', () => metadata({})),
            ).resolves.toBe('unchanged');
            expect(state.text).toBe('SELECT * FROM users');
            expect(steps).toEqual([]);
        });

        it('drops the result when the text or the connection changed while loading', async () => {
            const {editor, state} = createEditor('SELECT * FROM users');
            const resolveRelation = vi.fn(async () => {
                state.version += 1;
                return {status: 'found' as const, columns: ['id']};
            });
            await expect(
                expandWildcardsInEditor(editor, 'mysql', () => ({
                    contextKey: 'a',
                    resolveRelation,
                })),
            ).resolves.toBe('cancelled');
            expect(state.text).toBe('SELECT * FROM users');

            let contextKey = 'a';
            const switching = createEditor('SELECT * FROM users');
            await expandWildcardsInEditor(switching.editor, 'mysql', () => ({
                contextKey,
                resolveRelation: async () => {
                    contextKey = 'b';
                    return {status: 'found', columns: ['id']};
                },
            }));
            expect(switching.state.text).toBe('SELECT * FROM users');
        });

        it('never expands * into columns that SELECT * leaves out', async () => {
            const {editor, state} = createEditor('SELECT * FROM users');
            await expandWildcardsInEditor(editor, 'mysql', () => ({
                contextKey: 'a',
                resolveRelation: async () => ({
                    status: 'found',
                    columns: ['id', 'secret', 'email'],
                    invisible: ['secret'],
                }),
            }));
            expect(state.text).toBe('SELECT id, email FROM users');
        });

        it('drops the result when the model is disposed while loading', async () => {
            const {editor, state, steps} = createEditor('SELECT * FROM users');
            const resolveRelation = async () => {
                state.disposed = true;
                return {status: 'found' as const, columns: ['id']};
            };
            await expect(
                expandWildcardsInEditor(editor, 'mysql', () => ({
                    contextKey: 'a',
                    resolveRelation,
                })),
            ).resolves.toBe('cancelled');
            expect(state.text).toBe('SELECT * FROM users');
            expect(steps).toEqual([]);
        });
    });

    describe('qualifyObjectNamesInEditor', () => {
        it('qualifies columns from the loaded columns, across schemas, in one undo step', async () => {
            const {editor, state, steps} = createEditor(
                'SELECT name, amount FROM rpt.orders r JOIN shop.customers c ON customer_id = c.id',
            );
            const resolveRelation = vi.fn(
                async ({schema, name}: {schema?: string; name: string}) =>
                    schema === 'rpt' && name === 'orders'
                        ? {status: 'found' as const, columns: ['id', 'customer_id', 'amount']}
                        : {status: 'found' as const, columns: ['id', 'name']},
            );
            await expect(
                qualifyObjectNamesInEditor(editor, 'mysql', () => ({
                    contextKey: 'c',
                    resolveRelation,
                })),
            ).resolves.toBe('changed');
            expect(state.text).toBe(
                'SELECT c.name, r.amount FROM rpt.orders r JOIN shop.customers c ON r.customer_id = c.id',
            );
            expect(resolveRelation).toHaveBeenCalledWith({schema: 'shop', name: 'customers'});
            expect(steps).toEqual(['undo-stop', 'edit', 'undo-stop']);
        });

        it('does nothing without metadata, and only touches the selection', async () => {
            const sql = 'SELECT email FROM users;\nSELECT email FROM users';
            const bare = createEditor(sql);
            await expect(
                qualifyObjectNamesInEditor(bare.editor, 'mysql', () => undefined),
            ).resolves.toBe('unchanged');
            await expect(
                qualifyObjectNamesInEditor(bare.editor, 'mysql', () => metadata({})),
            ).resolves.toBe('unchanged');
            expect(bare.state.text).toBe(sql);

            const selected = createEditor(sql, {start: sql.indexOf('\n') + 1, end: sql.length});
            await qualifyObjectNamesInEditor(selected.editor, 'mysql', () =>
                metadata({users: ['id', 'email']}),
            );
            expect(selected.state.text).toBe(
                'SELECT email FROM users;\nSELECT users.email FROM users',
            );
        });
    });

    describe('hideBuiltInRename', () => {
        it("drops Monaco's Rename Symbol from the F1 palette and keeps the rest", () => {
            const editor = {
                getSupportedActions: () => [
                    {id: 'editor.action.rename'},
                    {id: 'tabularis.renameAlias'},
                ],
            } as unknown as Monaco.editor.ICodeEditor;
            hideBuiltInRename(editor);
            expect(editor.getSupportedActions().map((action) => action.id)).toEqual([
                'tabularis.renameAlias',
            ]);
            expect(() => hideBuiltInRename({} as Monaco.editor.ICodeEditor)).not.toThrow();
        });
    });

    describe('registerAliasRenameProvider', () => {
        const messages = {
            notAlias: 'not an alias',
            unsafe: 'unsafe',
            nameTaken: 'taken',
            invalidName: 'invalid',
        };

        const notify = vi.fn();

        /** Registers the provider on a fake Monaco and returns it with the editor. */
        function setup(sql: string) {
            const {editor} = createEditor(sql);
            const model = Object.assign(editor.getModel()!, {uri: {path: 'inmemory://1'}});
            let provider: Monaco.languages.RenameProvider | undefined;
            const disposable = {dispose: vi.fn()};
            const monaco = {
                languages: {
                    registerRenameProvider: vi.fn((_language: string, registered) => {
                        provider = registered;
                        return disposable;
                    }),
                },
            };
            const result = registerAliasRenameProvider(monaco as unknown as typeof Monaco, editor, {
                getDialect: () => 'postgres',
                getCapabilities: () => null,
                messages,
                notify,
            });
            if (!provider) throw new Error('no provider');
            const at = (column: number) => ({lineNumber: 1, column}) as Monaco.Position;
            const token = {} as Monaco.CancellationToken;
            return {provider, model, monaco, result, disposable, at, token};
        }

        it('resolves the alias under the cursor and renames it in the statement', () => {
            const sql = 'SELECT o.id FROM orders o';
            const {provider, model, monaco, result, disposable, at, token} = setup(sql);
            expect(monaco.languages.registerRenameProvider).toHaveBeenCalledWith('sql', provider);
            const textModel = model as unknown as Monaco.editor.ITextModel;
            expect(provider.resolveRenameLocation?.(textModel, at(8), token)).toEqual({
                range: {startLineNumber: 1, startColumn: 8, endLineNumber: 1, endColumn: 9},
                text: 'o',
            });
            const edits = provider.provideRenameEdits(
                textModel,
                at(8),
                'ord',
                token,
            ) as Monaco.languages.WorkspaceEdit;
            expect(
                edits.edits.map((edit) =>
                    'textEdit' in edit ? edit.textEdit.range.startColumn : 0,
                ),
            ).toEqual([8, 25]);
            result.dispose();
            expect(disposable.dispose).toHaveBeenCalled();
        });

        it('explains why it refuses, and ignores other models', () => {
            const {provider, model, at, token} = setup(
                'SELECT o.id FROM orders o JOIN users u ON true',
            );
            const textModel = model as unknown as Monaco.editor.ITextModel;
            expect(provider.resolveRenameLocation?.(textModel, at(15), token)).toMatchObject({
                rejectReason: 'not an alias',
            });
            expect(provider.provideRenameEdits(textModel, at(8), 'u', token)).toEqual({
                edits: [],
                rejectReason: 'taken',
            });
            expect(notify).toHaveBeenCalledWith('taken');
            const other = {} as Monaco.editor.ITextModel;
            expect(provider.resolveRenameLocation?.(other, at(8), token)).toBeNull();
            expect(provider.provideRenameEdits(other, at(8), 'x', token)).toBeNull();
        });
    });

    describe('runSqlEditorAction', () => {
        it('focuses the editor and runs its action', () => {
            const run = vi.fn(async () => undefined);
            const editor = {focus: vi.fn(), getAction: vi.fn(() => ({run}))};
            runSqlEditorAction(
                editor as unknown as Monaco.editor.IStandaloneCodeEditor,
                SQL_EDITOR_ACTIONS.insertSemicolons,
            );
            expect(editor.focus).toHaveBeenCalled();
            expect(editor.getAction).toHaveBeenCalledWith('tabularis.insertSemicolons');
            expect(run).toHaveBeenCalledOnce();
            expect(() =>
                runSqlEditorAction(undefined, SQL_EDITOR_ACTIONS.expandWildcards),
            ).not.toThrow();
        });
    });
});
