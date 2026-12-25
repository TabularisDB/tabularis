import {renderHook} from '@testing-library/react';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type * as Monaco from 'monaco-editor';
import {
    SQL_SMELLS_DEBOUNCE_MS,
    SQL_SMELLS_OWNER,
    useSqlSmells,
    type SqlSmellsOptions,
} from '@/hooks/useSqlSmells';
import {analyzeSqlSmells} from '@/utils/sqlSmells/analyze';

vi.mock('react-i18next', () => ({
    useTranslation: () => ({t: (key: string) => key}),
}));

vi.mock('@/utils/sqlSmells/analyze', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/utils/sqlSmells/analyze')>();
    return {...actual, analyzeSqlSmells: vi.fn(actual.analyzeSqlSmells)};
});

type Provider = Monaco.languages.CodeActionProvider;

function createFakeEditor(initial: string) {
    let value = initial;
    let version = 1;
    const listeners = new Set<() => void>();
    const setModelMarkers = vi.fn();
    const providers = new Set<Provider>();
    const commands = new Map<string, (accessor: unknown, ...args: unknown[]) => void>();
    const setSelection = vi.fn();
    const offsetAt = ({lineNumber, column}: {lineNumber: number; column: number}) => {
        const lines = value.split('\n');
        return (
            lines.slice(0, lineNumber - 1).reduce((n, line) => n + line.length + 1, 0) + column - 1
        );
    };
    const model = {
        uri: 'inmemory://model/1',
        getValue: () => value,
        getVersionId: () => version,
        isDisposed: () => false,
        getLanguageId: () => 'sql',
        getOffsetAt: offsetAt,
        getPositionAt: (offset: number) => {
            const before = value.slice(0, offset).split('\n');
            return {lineNumber: before.length, column: before[before.length - 1].length + 1};
        },
        onDidChangeContent: (listener: () => void) => {
            listeners.add(listener);
            return {dispose: () => listeners.delete(listener)};
        },
    };
    const monaco = {
        MarkerSeverity: {Error: 8, Warning: 4, Info: 2},
        editor: {
            setModelMarkers,
            registerCommand: (
                id: string,
                handler: (accessor: unknown, ...args: unknown[]) => void,
            ) => {
                commands.set(id, handler);
                return {dispose: () => commands.delete(id)};
            },
        },
        languages: {
            CodeActionTriggerType: {Invoke: 1, Auto: 2},
            registerCodeActionProvider: (_language: string, provider: Provider) => {
                providers.add(provider);
                return {dispose: () => providers.delete(provider)};
            },
        },
    };
    /** Runs the registered providers over the whole text with `markers` in context. */
    const codeActions = async (
        markers: Partial<Monaco.editor.IMarkerData>[],
        forModel = model,
        trigger = 1,
    ) => {
        const end = model.getPositionAt(value.length);
        const range = {
            getStartPosition: () => ({lineNumber: 1, column: 1}),
            getEndPosition: () => end,
        } as unknown as Monaco.Range;
        const context = {markers, trigger} as unknown as Monaco.languages.CodeActionContext;
        const lists = await Promise.all(
            [...providers].map((provider) =>
                provider.provideCodeActions(
                    forModel as unknown as Monaco.editor.ITextModel,
                    range,
                    context,
                    {} as Monaco.CancellationToken,
                ),
            ),
        );
        return lists.flatMap((list) => list?.actions ?? []);
    };
    /** Resolves `action` as Monaco does when it is picked. */
    const resolve = async (action: Monaco.languages.CodeAction) => {
        const [provider] = providers;
        return (
            (await provider.resolveCodeAction?.(action, {} as Monaco.CancellationToken)) ?? action
        );
    };
    return {
        target: {
            editor: {
                getModel: () => model,
                setSelection,
                focus: vi.fn(),
            } as unknown as Monaco.editor.IStandaloneCodeEditor,
            monaco: monaco as unknown as typeof Monaco,
        },
        setModelMarkers,
        setSelection,
        providers,
        commands,
        codeActions,
        resolve,
        edit(next: string) {
            value = next;
            version++;
            listeners.forEach((listener) => listener());
        },
        bumpVersion() {
            version++;
        },
    };
}

const options = (overrides: Partial<SqlSmellsOptions> = {}): SqlSmellsOptions => ({
    dialect: 'postgres',
    disabledRules: [],
    getMetadata: () => undefined,
    ...overrides,
});

const lastMarkers = (fake: ReturnType<typeof createFakeEditor>) =>
    fake.setModelMarkers.mock.calls[fake.setModelMarkers.mock.calls.length - 1];

describe('useSqlSmells', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('publishes warning markers under its own owner at once', () => {
        const fake = createFakeEditor('DELETE FROM t');
        renderHook(() => useSqlSmells(fake.target, options()));
        const [, owner, markers] = lastMarkers(fake);
        expect(owner).toBe(SQL_SMELLS_OWNER);
        expect(markers).toEqual([
            expect.objectContaining({
                severity: 4,
                code: 'deleteUpdateWithoutWhere',
                message: 'editor.smells.deleteUpdateWithoutWhere',
                startColumn: 1,
                endColumn: 7,
            }),
            expect.objectContaining({code: 'missingSemicolon', startColumn: 13, endColumn: 14}),
        ]);
    });

    it('skips disabled rules', () => {
        const fake = createFakeEditor('DELETE FROM t');
        renderHook(() => useSqlSmells(fake.target, options({disabledRules: ['missingSemicolon']})));
        expect(lastMarkers(fake)[2].map((m: Monaco.editor.IMarkerData) => m.code)).toEqual([
            'deleteUpdateWithoutWhere',
        ]);
    });

    it('re-analyzes once typing settles', async () => {
        const fake = createFakeEditor('SELECT 1;');
        renderHook(() => useSqlSmells(fake.target, options()));
        expect(lastMarkers(fake)[2]).toEqual([]);
        fake.edit('SELECT * FROM t;');
        expect(lastMarkers(fake)[2]).toEqual([]);
        await vi.advanceTimersByTimeAsync(SQL_SMELLS_DEBOUNCE_MS);
        expect(lastMarkers(fake)[2]).toEqual([expect.objectContaining({code: 'selectStar'})]);
    });

    it('clears markers and the quick-fix provider when turned off', () => {
        const fake = createFakeEditor('DELETE FROM t');
        const {rerender} = renderHook(
            ({on}: {on: boolean}) => useSqlSmells(fake.target, on ? options() : undefined),
            {initialProps: {on: true}},
        );
        expect(fake.providers.size).toBe(1);
        rerender({on: false});
        expect(lastMarkers(fake)).toEqual([expect.anything(), SQL_SMELLS_OWNER, []]);
        expect(fake.providers.size).toBe(0);
    });

    it('offers an insert-semicolon fix as a versioned edit', async () => {
        const fake = createFakeEditor('SELECT 1');
        renderHook(() => useSqlSmells(fake.target, options()));
        const actions = await fake.codeActions([{code: 'missingSemicolon'}]);
        expect(actions).toHaveLength(1);
        expect(actions[0]).toMatchObject({
            title: 'editor.smells.fixInsertSemicolon',
            kind: 'quickfix',
            edit: {
                edits: [
                    {
                        versionId: 1,
                        textEdit: {
                            range: {startColumn: 9, endColumn: 9},
                            text: ';',
                        },
                    },
                ],
            },
        });
    });

    it('offers nothing without a smell marker, or for another model', async () => {
        const fake = createFakeEditor('SELECT 1');
        renderHook(() => useSqlSmells(fake.target, options()));
        expect(await fake.codeActions([{code: 'unresolvedRelation'}])).toEqual([]);
        const other = {...fake.target.editor.getModel()};
        expect(await fake.codeActions([{code: 'missingSemicolon'}], other as never)).toEqual([]);
    });

    it('expands * from metadata once picked, and offers nothing without it', async () => {
        const fake = createFakeEditor('SELECT * FROM users;');
        const resolveRelation = vi.fn(async () => ({
            status: 'found' as const,
            columns: ['id', 'email'],
        }));
        const {rerender} = renderHook(
            ({withMetadata}: {withMetadata: boolean}) =>
                useSqlSmells(
                    fake.target,
                    options({
                        getMetadata: () =>
                            withMetadata ? {contextKey: 'ctx', resolveRelation} : undefined,
                    }),
                ),
            {initialProps: {withMetadata: false}},
        );
        expect(await fake.codeActions([{code: 'selectStar'}])).toEqual([]);
        rerender({withMetadata: true});
        const [action] = await fake.codeActions([{code: 'selectStar'}]);
        expect(action).toMatchObject({title: 'editor.expandWildcards', edit: undefined});
        expect(await fake.resolve(action)).toMatchObject({
            edit: {edits: [{versionId: 1, textEdit: {text: 'id, email'}}]},
        });
    });

    it('loads no columns to offer *, for the light bulb or a hover', async () => {
        const fake = createFakeEditor('SELECT * FROM users');
        const resolveRelation = vi.fn(async () => ({status: 'found' as const, columns: ['id']}));
        renderHook(() =>
            useSqlSmells(
                fake.target,
                options({getMetadata: () => ({contextKey: 'ctx', resolveRelation})}),
            ),
        );
        for (const trigger of [1, 2]) {
            const actions = await fake.codeActions(
                [{code: 'selectStar'}, {code: 'missingSemicolon'}],
                undefined,
                trigger,
            );
            expect(actions.map((action) => action.title)).toEqual([
                'editor.expandWildcards',
                'editor.smells.fixInsertSemicolon',
            ]);
        }
        expect(resolveRelation).not.toHaveBeenCalled();
    });

    it('leaves the * fix empty when the connection context changed while columns loaded', async () => {
        const fake = createFakeEditor('SELECT * FROM users;');
        let contextKey = 'schema-a';
        const resolveRelation = vi.fn(async () => {
            contextKey = 'schema-b';
            return {status: 'found' as const, columns: ['id']};
        });
        renderHook(() =>
            useSqlSmells(
                fake.target,
                options({getMetadata: () => ({contextKey, resolveRelation})}),
            ),
        );
        const [action] = await fake.codeActions([{code: 'selectStar'}]);
        expect((await fake.resolve(action)).edit).toBeUndefined();
    });

    it('versions the * fix to the text it was offered for', async () => {
        const fake = createFakeEditor('SELECT * FROM users;');
        const resolveRelation = vi.fn(async () => {
            fake.bumpVersion();
            return {status: 'found' as const, columns: ['id']};
        });
        renderHook(() =>
            useSqlSmells(
                fake.target,
                options({getMetadata: () => ({contextKey: 'ctx', resolveRelation})}),
            ),
        );
        const [action] = await fake.codeActions([{code: 'selectStar'}]);
        // Monaco refuses an edit whose version is not the model's current one.
        expect(await fake.resolve(action)).toMatchObject({edit: {edits: [{versionId: 1}]}});
    });

    it('offers Add WHERE, also for the light bulb, and selects its placeholder', async () => {
        const fake = createFakeEditor('DELETE FROM t RETURNING id;');
        renderHook(() => useSqlSmells(fake.target, options()));
        const [action] = await fake.codeActions([{code: 'deleteUpdateWithoutWhere'}], undefined, 2);
        expect(action).toMatchObject({
            title: 'editor.smells.fixAddWhere',
            edit: {
                edits: [
                    {
                        textEdit: {
                            range: {startColumn: 14, endColumn: 14},
                            text: ' WHERE <condition>',
                        },
                    },
                ],
            },
            command: {arguments: [20, 31, '<condition>']},
        });
        // Monaco runs the command after the edit; the text here is the edited one.
        fake.edit('DELETE FROM t WHERE <condition> RETURNING id;');
        const select = fake.commands.get(action.command?.id ?? '');
        select?.({}, 20, 31, '<condition>');
        expect(fake.setSelection).toHaveBeenCalledWith({
            startLineNumber: 1,
            startColumn: 21,
            endLineNumber: 1,
            endColumn: 32,
        });
        // A refused edit leaves other text there: nothing is selected.
        fake.edit('DELETE FROM t RETURNING id;');
        select?.({}, 20, 31, '<condition>');
        expect(fake.setSelection).toHaveBeenCalledTimes(1);
    });

    it('drops its select command when turned off', () => {
        const fake = createFakeEditor('SELECT 1');
        const {rerender} = renderHook(
            ({on}: {on: boolean}) => useSqlSmells(fake.target, on ? options() : undefined),
            {initialProps: {on: true}},
        );
        expect(fake.commands.size).toBe(1);
        rerender({on: false});
        expect(fake.commands.size).toBe(0);
    });

    it('analyzes each text version once, for markers and quick-fixes alike', async () => {
        vi.mocked(analyzeSqlSmells).mockClear();
        const fake = createFakeEditor('DELETE FROM t');
        renderHook(() => useSqlSmells(fake.target, options()));
        await fake.codeActions([{code: 'deleteUpdateWithoutWhere'}]);
        await fake.codeActions([{code: 'missingSemicolon'}]);
        expect(analyzeSqlSmells).toHaveBeenCalledTimes(1);
        fake.edit('DELETE FROM t;');
        await fake.codeActions([{code: 'deleteUpdateWithoutWhere'}]);
        vi.advanceTimersByTime(SQL_SMELLS_DEBOUNCE_MS);
        expect(analyzeSqlSmells).toHaveBeenCalledTimes(2);
    });
});
