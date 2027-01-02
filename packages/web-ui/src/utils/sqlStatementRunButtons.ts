import type * as Monaco from 'monaco-editor';
import {optionsFor, stripLeadingComments, type DialectInput, type Statement} from './sqlSplitter';

/** Quiet time after typing or scrolling before the buttons are placed again. */
export const STATEMENT_RUN_BUTTONS_DEBOUNCE_MS = 150;

const BUTTON_CLASS =
    'sql-statement-run-button focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';
const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Offset of the first character of a statement that is not a leading comment
 * or whitespace. A statement made only of comments keeps its own start.
 */
export function getStatementCodeStart(
    source: string,
    statement: Statement,
    dialect: DialectInput,
): number {
    const {start, end} = statement.range;
    const slice = source.slice(start, end);
    const {hashComments, nestedBlockComments} = optionsFor(dialect);
    const code = stripLeadingComments(slice, {hashComments, nestedBlockComments});
    return code ? start + slice.length - code.length : start;
}

/**
 * The statements whose first code character lies in `[from, to]`, each with
 * that offset. Statements are sorted by offset, so a binary search finds the
 * first candidate and the work stays proportional to the visible window, not
 * to the script.
 */
export function getStatementRunTargets(
    source: string,
    statements: readonly Statement[],
    dialect: DialectInput,
    from: number,
    to: number,
): {offset: number; statement: Statement}[] {
    let low = 0;
    let high = statements.length;
    while (low < high) {
        const middle = (low + high) >> 1;
        if (statements[middle].range.end < from) low = middle + 1;
        else high = middle;
    }
    const targets: {offset: number; statement: Statement}[] = [];
    for (let index = low; index < statements.length; index++) {
        const statement = statements[index];
        if (statement.range.start > to) break;
        const offset = getStatementCodeStart(source, statement, dialect);
        if (offset >= from && offset <= to) targets.push({offset, statement});
    }
    return targets;
}

/**
 * The statement whose first code line is `lineNumber`; with several starting
 * on the same line, the first of them. Read from the current text, so a click
 * always runs what is next to the button now.
 */
export function getStatementStartingOnLine(
    model: Monaco.editor.ITextModel,
    statements: readonly Statement[],
    dialect: DialectInput,
    lineNumber: number,
): Statement | undefined {
    if (lineNumber < 1 || lineNumber > model.getLineCount()) return undefined;
    const from = model.getOffsetAt({lineNumber, column: 1});
    const to = model.getOffsetAt({lineNumber, column: model.getLineMaxColumn(lineNumber)});
    return getStatementRunTargets(model.getValue(), statements, dialect, from, to)[0]?.statement;
}

function createPlayIcon(): SVGSVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('aria-hidden', 'true');
    const shape = document.createElementNS(SVG_NS, 'polygon');
    shape.setAttribute('points', '6 3 20 12 6 21 6 3');
    shape.setAttribute('fill', 'currentColor');
    svg.appendChild(shape);
    return svg;
}

export interface StatementRunButtonsOptions {
    getStatements: (model: Monaco.editor.ITextModel) => readonly Statement[];
    getDialect: () => DialectInput;
    onRun: (sql: string) => void;
    /** Accessible name of the button on `lineNumber`. */
    getLabel: (lineNumber: number) => string;
    /** Tooltip shared by every button. */
    getTooltip: () => string;
}

/**
 * Places a run button in the glyph margin on the first code line of each
 * statement in view. Buttons are real `<button>`s with a name and a tooltip;
 * only the visible lines get one, and they are placed again after typing or
 * scrolling settles, so a long script costs no more than a short one.
 */
export function installStatementRunButtons(
    editor: Monaco.editor.ICodeEditor,
    monaco: typeof Monaco,
    options: StatementRunButtonsOptions,
): Monaco.IDisposable {
    const widgets = new Map<number, Monaco.editor.IGlyphMarginWidget>();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const runLine = (lineNumber: number): void => {
        const model = editor.getModel();
        if (!model) return;
        const statement = getStatementStartingOnLine(
            model,
            options.getStatements(model),
            options.getDialect(),
            lineNumber,
        );
        if (statement) options.onRun(statement.text);
    };

    const createWidget = (lineNumber: number): Monaco.editor.IGlyphMarginWidget => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = BUTTON_CLASS;
        button.tabIndex = -1;
        button.dataset.line = String(lineNumber);
        button.setAttribute('aria-label', options.getLabel(lineNumber));
        button.title = options.getTooltip();
        button.appendChild(createPlayIcon());
        // Keep Monaco from moving the cursor or starting a selection.
        button.addEventListener('mousedown', (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        button.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            runLine(lineNumber);
        });
        const id = `tabularis.statementRun.${lineNumber}`;
        return {
            getId: () => id,
            getDomNode: () => button,
            getPosition: () => ({
                lane: monaco.editor.GlyphMarginLane.Center,
                zIndex: 1,
                range: {
                    startLineNumber: lineNumber,
                    startColumn: 1,
                    endLineNumber: lineNumber,
                    endColumn: 1,
                },
            }),
        };
    };

    const update = (): void => {
        timer = null;
        if (disposed) return;
        const model = editor.getModel();
        const wanted = new Set<number>();
        if (model) {
            const source = model.getValue();
            const statements = options.getStatements(model);
            const dialect = options.getDialect();
            for (const range of editor.getVisibleRanges()) {
                const from = model.getOffsetAt({lineNumber: range.startLineNumber, column: 1});
                const to = model.getOffsetAt({
                    lineNumber: range.endLineNumber,
                    column: model.getLineMaxColumn(range.endLineNumber),
                });
                for (const {offset} of getStatementRunTargets(
                    source,
                    statements,
                    dialect,
                    from,
                    to,
                )) {
                    wanted.add(model.getPositionAt(offset).lineNumber);
                }
            }
        }
        for (const [lineNumber, widget] of widgets) {
            if (wanted.has(lineNumber)) continue;
            editor.removeGlyphMarginWidget(widget);
            widgets.delete(lineNumber);
        }
        for (const lineNumber of wanted) {
            if (widgets.has(lineNumber)) continue;
            const widget = createWidget(lineNumber);
            widgets.set(lineNumber, widget);
            editor.addGlyphMarginWidget(widget);
        }
    };

    const schedule = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(update, STATEMENT_RUN_BUTTONS_DEBOUNCE_MS);
    };

    const disposables = [
        editor.onDidChangeModelContent(schedule),
        editor.onDidChangeModel(schedule),
        editor.onDidScrollChange(schedule),
        editor.onDidLayoutChange(schedule),
    ];
    update();

    return {
        dispose() {
            disposed = true;
            if (timer) clearTimeout(timer);
            timer = null;
            disposables.forEach((disposable) => disposable.dispose());
            for (const widget of widgets.values()) editor.removeGlyphMarginWidget(widget);
            widgets.clear();
        },
    };
}
