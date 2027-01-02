import {afterEach, describe, expect, it, vi} from 'vitest';
import type * as Monaco from 'monaco-editor';
import {splitBatches, type DialectInput} from '@/utils/sqlSplitter';
import {
    STATEMENT_RUN_BUTTONS_DEBOUNCE_MS,
    getStatementCodeStart,
    getStatementRunTargets,
    getStatementStartingOnLine,
    installStatementRunButtons,
} from '@/utils/sqlStatementRunButtons';

/** A text model with Monaco's offset/position arithmetic over a plain string. */
function createModel(initial: string) {
    let text = initial;
    let version = 1;
    const lineStarts = () => {
        const starts = [0];
        for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
        return starts;
    };
    const model = {
        getValue: () => text,
        getVersionId: () => version,
        getLineCount: () => lineStarts().length,
        getLineMaxColumn: (line: number) => {
            const starts = lineStarts();
            const end = line < starts.length ? starts[line] - 1 : text.length;
            return end - starts[line - 1] + 1;
        },
        getOffsetAt: ({lineNumber, column}: {lineNumber: number; column: number}) =>
            lineStarts()[lineNumber - 1] + column - 1,
        getPositionAt: (offset: number) => {
            const starts = lineStarts();
            let line = 0;
            while (line + 1 < starts.length && starts[line + 1] <= offset) line++;
            return {lineNumber: line + 1, column: offset - starts[line] + 1};
        },
        setValue: (next: string) => {
            text = next;
            version += 1;
        },
    };
    return model;
}

type FakeModel = ReturnType<typeof createModel>;

function createEditor(model: FakeModel, visible: {start: number; end: number}[]) {
    const listeners: Record<string, Array<() => void>> = {};
    const on = (name: string) => (listener: () => void) => {
        (listeners[name] ??= []).push(listener);
        return {
            dispose: () => {
                listeners[name] = listeners[name].filter((other) => other !== listener);
            },
        };
    };
    const widgets = new Map<string, Monaco.editor.IGlyphMarginWidget>();
    const editor = {
        getModel: () => model,
        getVisibleRanges: () =>
            (visible.length ? visible : [{start: 1, end: model.getLineCount()}]).map(
                ({start, end}) => ({startLineNumber: start, endLineNumber: end}),
            ),
        addGlyphMarginWidget: vi.fn((widget: Monaco.editor.IGlyphMarginWidget) => {
            widgets.set(widget.getId(), widget);
        }),
        removeGlyphMarginWidget: vi.fn((widget: Monaco.editor.IGlyphMarginWidget) => {
            widgets.delete(widget.getId());
        }),
        onDidChangeModelContent: on('content'),
        onDidChangeModel: on('model'),
        onDidScrollChange: on('scroll'),
        onDidLayoutChange: on('layout'),
    };
    const fire = (name: string) => listeners[name]?.forEach((listener) => listener());
    const buttons = () =>
        [...widgets.values()]
            .map((widget) => widget.getDomNode() as HTMLButtonElement)
            .sort((a, b) => Number(a.dataset.line) - Number(b.dataset.line));
    const lines = () =>
        [...widgets.values()]
            .map((widget) => widget.getPosition().range.startLineNumber)
            .sort((a, b) => a - b);
    return {
        editor: editor as unknown as Monaco.editor.ICodeEditor,
        raw: editor,
        fire,
        buttons,
        lines,
        listeners,
    };
}

const monaco = {editor: {GlyphMarginLane: {Center: 2}}} as unknown as typeof Monaco;

function install(
    sql: string,
    visible?: {start: number; end: number}[],
    dialect: DialectInput = 'postgres',
) {
    const model = createModel(sql);
    const fake = createEditor(model, visible ?? []);
    const onRun = vi.fn();
    const getStatements = vi.fn((m: Monaco.editor.ITextModel) =>
        splitBatches(m.getValue(), dialect),
    );
    const installation = installStatementRunButtons(fake.editor, monaco, {
        getStatements,
        getDialect: () => dialect,
        onRun,
        getLabel: (line) => `Run statement on line ${line}`,
        getTooltip: () => 'Run this statement',
    });
    return {...fake, model, onRun, getStatements, installation};
}

describe('sqlStatementRunButtons', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    describe('getStatementCodeStart', () => {
        it.each([
            ['plain statement', 'SELECT 1;', 'postgres', 0],
            ['leading line comment', '-- header\nSELECT 1;', 'postgres', 10],
            ['leading block comment over lines', '/* a\n b */\n  SELECT 1;', 'postgres', 13],
            ['several leading comments', '-- a\n/* b */ -- c\nSELECT 1;', 'postgres', 18],
            ['MySQL hash comment', '# note\nSELECT 1;', 'mysql', 7],
            ['comment on the same line', '/* x */ SELECT 1;', 'postgres', 8],
            [
                'PostgreSQL nested block comment',
                '/* outer\n /* inner */\n still outer */\nSELECT 1;',
                'postgres',
                38,
            ],
            [
                'MSSQL nested block comment',
                '/* outer /* inner */ still outer */\nSELECT 1;',
                'mssql',
                36,
            ],
            ['MySQL flat block comment', '/* outer /* inner */ SELECT 1;', 'mysql', 21],
        ])('skips to the code: %s', (_name, sql, dialect, expected) => {
            const [statement] = splitBatches(sql, dialect);
            expect(getStatementCodeStart(sql, statement, dialect)).toBe(expected);
        });

        it('keeps # as code where it is not a comment', () => {
            const sql = 'SELECT 1 # 2;';
            const [statement] = splitBatches(sql, 'postgres');
            expect(getStatementCodeStart(sql, statement, 'postgres')).toBe(0);
        });

        it('keeps the start of a statement made only of a comment', () => {
            const sql = '/*!40101 SET NAMES utf8 */;';
            const [statement] = splitBatches(sql, 'mysql');
            expect(getStatementCodeStart(sql, statement, 'mysql')).toBe(statement.range.start);
        });
    });

    describe('getStatementRunTargets', () => {
        const sql = 'SELECT 1;\n-- two\nSELECT 2;\n\nSELECT\n  3;';
        const statements = splitBatches(sql, 'postgres');

        it('finds every statement in a window that covers the script', () => {
            expect(
                getStatementRunTargets(sql, statements, 'postgres', 0, sql.length).map(
                    ({offset, statement}) => [offset, statement.text],
                ),
            ).toEqual([
                [0, 'SELECT 1'],
                // The comment stays in the SQL that runs, as with Run at cursor.
                [17, '-- two\nSELECT 2'],
                [28, 'SELECT\n  3'],
            ]);
        });

        it('leaves out a statement whose first code line is outside the window', () => {
            // Window starts on "  3;": the statement began above it.
            const from = sql.indexOf('  3');
            expect(getStatementRunTargets(sql, statements, 'postgres', from, sql.length)).toEqual(
                [],
            );
        });

        it('uses the code line, not the comment above it', () => {
            // Window is only the "-- two" line.
            expect(getStatementRunTargets(sql, statements, 'postgres', 10, 16)).toEqual([]);
            expect(
                getStatementRunTargets(sql, statements, 'postgres', 17, 26).map(
                    ({statement}) => statement.text,
                ),
            ).toEqual(['-- two\nSELECT 2']);
        });

        it('returns nothing for an empty script', () => {
            expect(getStatementRunTargets('', [], 'postgres', 0, 0)).toEqual([]);
        });

        it('only looks at the statements near the window in a large script', () => {
            const big = Array.from({length: 20_000}, (_, i) => `SELECT ${i};`).join('\n');
            const all = splitBatches(big, 'postgres');
            const model = createModel(big);
            const from = model.getOffsetAt({lineNumber: 10_001, column: 1});
            const to = model.getOffsetAt({lineNumber: 10_040, column: 1});
            const targets = getStatementRunTargets(big, all, 'postgres', from, to);
            expect(targets).toHaveLength(40);
            expect(targets[0].statement.text).toBe('SELECT 10000');
        });
    });

    describe('getStatementStartingOnLine', () => {
        it('returns the first statement when several start on one line', () => {
            const model = createModel('SELECT 1; SELECT 2;\nSELECT 3;');
            const statements = splitBatches(model.getValue(), 'postgres');
            const asModel = model as unknown as Monaco.editor.ITextModel;
            expect(getStatementStartingOnLine(asModel, statements, 'postgres', 1)?.text).toBe(
                'SELECT 1',
            );
            expect(getStatementStartingOnLine(asModel, statements, 'postgres', 2)?.text).toBe(
                'SELECT 3',
            );
        });

        it.each([0, 3, 99])('returns nothing for line %s', (line) => {
            const model = createModel('SELECT 1;\n\n');
            const statements = splitBatches(model.getValue(), 'postgres');
            expect(
                getStatementStartingOnLine(
                    model as unknown as Monaco.editor.ITextModel,
                    statements,
                    'postgres',
                    line,
                ),
            ).toBeUndefined();
        });
    });

    describe('installStatementRunButtons', () => {
        it('puts one labelled button on the first code line of each statement', () => {
            const sql = '-- first\nSELECT 1;\n\nUPDATE t\n  SET a = 1;\nSELECT 2; SELECT 3;';
            const {lines, buttons, installation} = install(sql);

            expect(lines()).toEqual([2, 4, 6]);
            const [button] = buttons();
            expect(button.tagName).toBe('BUTTON');
            expect(button.type).toBe('button');
            expect(button).toHaveAttribute('aria-label', 'Run statement on line 2');
            expect(button).toHaveAttribute('title', 'Run this statement');
            expect(button.className).toContain('focus-visible:outline-focus');
            expect(button.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
            installation.dispose();
        });

        it('runs exactly the statement beside the clicked button', () => {
            const sql = 'SELECT 1;\nDELETE FROM t\n  WHERE id = 2;\nSELECT 3;';
            const {buttons, onRun, installation} = install(sql);

            buttons()[1].click();

            expect(onRun).toHaveBeenCalledExactlyOnceWith('DELETE FROM t\n  WHERE id = 2');
            installation.dispose();
        });

        it('runs a T-SQL batch as one unit, like Run statement at cursor', () => {
            const sql = 'DECLARE @x INT = 1;\nSELECT @x;\nGO\nSELECT 2;';
            const {lines, buttons, onRun, installation} = install(sql, undefined, 'mssql');

            expect(lines()).toEqual([1, 4]);
            buttons()[0].click();
            expect(onRun).toHaveBeenCalledExactlyOnceWith('DECLARE @x INT = 1;\nSELECT @x;');
            installation.dispose();
        });

        it('keeps the mouse down from reaching the editor', () => {
            const {buttons, installation} = install('SELECT 1;');
            const event = new MouseEvent('mousedown', {bubbles: true, cancelable: true});
            const parent = document.createElement('div');
            const parentListener = vi.fn();
            parent.addEventListener('mousedown', parentListener);
            parent.appendChild(buttons()[0]);

            buttons()[0].dispatchEvent(event);

            expect(event.defaultPrevented).toBe(true);
            expect(parentListener).not.toHaveBeenCalled();
            installation.dispose();
        });

        it('moves the buttons once typing settles', () => {
            vi.useFakeTimers();
            const {model, fire, lines, installation} = install('SELECT 1;\nSELECT 2;');
            expect(lines()).toEqual([1, 2]);

            model.setValue('SELECT 1;\n\n\nSELECT 2;\nSELECT 3;');
            fire('content');
            vi.advanceTimersByTime(STATEMENT_RUN_BUTTONS_DEBOUNCE_MS - 1);
            expect(lines()).toEqual([1, 2]);
            vi.advanceTimersByTime(1);
            expect(lines()).toEqual([1, 4, 5]);
            installation.dispose();
        });

        it('splits once per pause in typing, not per keystroke', () => {
            vi.useFakeTimers();
            const {model, fire, getStatements, installation} = install('SELECT 1;');
            getStatements.mockClear();

            for (let i = 0; i < 20; i++) {
                model.setValue(`SELECT ${'1'.repeat(i + 2)};`);
                fire('content');
                vi.advanceTimersByTime(20);
            }
            expect(getStatements).not.toHaveBeenCalled();
            vi.advanceTimersByTime(STATEMENT_RUN_BUTTONS_DEBOUNCE_MS);
            expect(getStatements).toHaveBeenCalledOnce();
            installation.dispose();
        });

        it('runs what is on the line now when clicked before the buttons move', () => {
            vi.useFakeTimers();
            const {model, fire, buttons, onRun, installation} = install(
                'SELECT 1;\nSELECT 2;\nSELECT 3;',
            );
            const [, second, third] = buttons();

            // A blank line inserted above line 2; the buttons have not moved yet.
            model.setValue('SELECT 1;\n\nSELECT 2;\nSELECT 3;');
            fire('content');
            second.click();
            expect(onRun).not.toHaveBeenCalled();
            third.click();
            expect(onRun).toHaveBeenCalledExactlyOnceWith('SELECT 2');
            installation.dispose();
        });

        it('only creates buttons for the visible lines of a large script', () => {
            vi.useFakeTimers();
            const sql = Array.from({length: 20_000}, (_, i) => `SELECT ${i};`).join('\n');
            const visible = [{start: 5_001, end: 5_040}];
            const {raw, lines, fire, installation} = install(sql, visible);

            expect(lines()).toHaveLength(40);
            expect(lines()[0]).toBe(5_001);

            visible[0] = {start: 5_021, end: 5_060};
            fire('scroll');
            vi.advanceTimersByTime(STATEMENT_RUN_BUTTONS_DEBOUNCE_MS);
            expect(lines()).toHaveLength(40);
            expect(lines()[0]).toBe(5_021);
            // Only the 20 lines that came into view were added.
            expect(raw.addGlyphMarginWidget).toHaveBeenCalledTimes(60);
            expect(raw.removeGlyphMarginWidget).toHaveBeenCalledTimes(20);
            installation.dispose();
        });

        it('shows no buttons for an empty or comment-only script', () => {
            expect(install('').lines()).toEqual([]);
            expect(install('-- nothing to run\n').lines()).toEqual([]);
        });

        it('removes every button and listener on dispose', () => {
            vi.useFakeTimers();
            const {lines, listeners, fire, model, installation, getStatements} =
                install('SELECT 1;\nSELECT 2;');
            model.setValue('SELECT 1;');
            fire('content');

            installation.dispose();
            getStatements.mockClear();
            vi.advanceTimersByTime(STATEMENT_RUN_BUTTONS_DEBOUNCE_MS);

            expect(lines()).toEqual([]);
            expect(getStatements).not.toHaveBeenCalled();
            expect(Object.values(listeners).flat()).toEqual([]);
        });
    });
});
