import type {editor, IRange} from 'monaco-editor';
import {createRequestId} from '@/api/errors';
import type {SchemaReference} from '@/types/ai';
import {endsInsideLineComment, maskSqlComments} from './sqlSplitter/comments';
import {optionsFor, skipTrivia, splitStatements, type Statement} from './sqlSplitter';
import {scanToken} from './sqlSplitter/tokenizer';
import {resolveSqlSyntax, type SqlSyntax} from './sqlSyntax';

export interface SqlSelection {
    id: string;
    scope: string;
    editor: editor.IStandaloneCodeEditor;
    model: editor.ITextModel;
    /** Where the selection was captured. `target` follows it from there. */
    range: IRange;
    target: editor.IEditorDecorationsCollection;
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
        range,
        target: codeEditor.createDecorationsCollection(),
        sql,
    };
}

/**
 * Highlights the SQL that Replace will overwrite and follows it while the rest
 * of the console is edited. Returns the cleanup.
 */
export function trackSqlSelection({range, target}: SqlSelection): () => void {
    target.set([
        {
            range,
            options: {
                className: 'ai-edit-target-highlight',
                // TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges
                stickiness: 1,
            },
        },
    ]);
    return () => target.clear();
}

/** The range of the selected SQL now, or null once that SQL was changed. */
function currentRange({editor, model, target, sql}: SqlSelection) {
    if (model.isDisposed() || editor.getModel() !== model || editor.getRawOptions().readOnly) {
        return null;
    }
    const range = target.getRange(0);
    return range && model.getValueInRange(range) === sql ? range : null;
}

export function isCurrentSqlSelection(selection: SqlSelection): boolean {
    return currentRange(selection) !== null;
}

export function replaceSqlSelection(
    selection: SqlSelection,
    sql: string,
    syntax: SqlSyntax = resolveSqlSyntax(undefined),
): boolean {
    const range = currentRange(selection);
    if (!sql.trim() || !range) return false;
    const {editor} = selection;
    // Keep indentation and the newline when the user selected whole lines.
    const replacement = matchTerminator(selection, sql.trim(), syntax);
    const text = selection.sql.replace(selection.sql.trim(), () => replacement);
    editor.pushUndoStop();
    const applied = editor.executeEdits('ai.editSelection', [
        {range, text, forceMoveMarkers: true},
    ]);
    editor.pushUndoStop();
    // The console may have been scrolled away from the selection meanwhile.
    editor.revealRangeInCenterIfOutsideViewport(range);
    return applied;
}

/** The statements the selection touches: a fragment does not name its own tables. */
function statementsAround(selection: SqlSelection, syntax: SqlSyntax) {
    const {model} = selection;
    const range = currentRange(selection) ?? selection.range;
    const source = model.getValue();
    const start = model.getOffsetAt({lineNumber: range.startLineNumber, column: range.startColumn});
    const end = model.getOffsetAt({lineNumber: range.endLineNumber, column: range.endColumn});
    const statements: Statement[] = splitStatements(source, syntax).filter(
        (statement) => statement.range.start < end && statement.range.end > start,
    );
    return {source, end, statements};
}

export function selectedStatementContext(selection: SqlSelection, syntax: SqlSyntax): string {
    return statementsAround(selection, syntax)
        .statements.map((statement) => statement.text)
        .join('\n');
}

function terminatorIndex(sql: string, syntax: SqlSyntax): number {
    const code = maskSqlComments(sql, optionsFor(syntax)).text.trimEnd();
    return code.endsWith(';') ? code.length - 1 : -1;
}

/**
 * Gives `sql` the terminator of the selected SQL. Models add or drop the final
 * `;`, which would leave `;;`, end a subquery early or join two statements.
 */
export function matchTerminator(selection: SqlSelection, sql: string, syntax: SqlSyntax): string {
    const options = optionsFor(syntax);
    const terminated = terminatorIndex(selection.sql, syntax) >= 0;
    const index = terminatorIndex(sql, syntax);
    if (terminated && index < 0) return `${sql}${endsInsideLineComment(sql, options) ? '\n' : ''};`;
    if (terminated || index < 0) {
        // A trailing comment must not absorb text outside the tracked range.
        if (endsInsideLineComment(sql, options) && !/[\r\n]\s*$/.test(selection.sql)) {
            const range = currentRange(selection);
            if (
                range &&
                /\S/.test(
                    selection.model.getLineContent(range.endLineNumber).slice(range.endColumn - 1),
                )
            ) {
                return sql + selection.model.getEOL();
            }
        }
        return sql;
    }

    const {source, end, statements} = statementsAround(selection, syntax);
    const goesOn =
        source[skipTrivia(source, end, options)] === ';' ||
        statements.some((statement) => statement.range.end > end);
    // At the end of the script or of a `GO` batch the added `;` is harmless.
    return goesOn ? sql.slice(0, index).trimEnd() : sql;
}

const NAME =
    '"(?:[^"\\n]|"")+"|`(?:[^`\\n]|``)+`|\\[(?:[^\\]\\n]|\\]\\])+\\]|[\\p{L}_][\\p{L}\\p{N}_$#@]*';
const NAMES = new RegExp(`(?:${NAME})(?:\\s*\\.\\s*(?:${NAME}))*`, 'gu');
const MAX_REFERENCES = 1000;

/**
 * Every identifier in `texts`, so the host can describe the tables they name.
 *
 * The host matches them with the tables that exist, so keywords, columns and
 * words of a comment do no harm, while tables in a CTE, a subquery or a
 * sentence like "join customers" are found without parsing each dialect.
 */
export function schemaReferences(texts: string[]): SchemaReference[] {
    const found = new Map<string, SchemaReference>();
    const add = (name: string, schema?: string) => {
        const key = JSON.stringify([schema?.toLowerCase(), name.toLowerCase()]);
        if (found.size < MAX_REFERENCES && !found.has(key)) {
            found.set(key, schema === undefined ? {name} : {schema, name});
        }
    };
    for (const text of texts) {
        for (const [chain] of text.matchAll(NAMES)) {
            const names = (chain.match(new RegExp(NAME, 'gu')) ?? []).map((name) => {
                const quote = name[0];
                if (quote === '[') return name.slice(1, -1).replaceAll(']]', ']');
                if (quote !== '"' && quote !== '`') return name;
                return name.slice(1, -1).replaceAll(quote + quote, quote);
            });
            names.forEach((name, index) => {
                add(name);
                if (index > 0) add(name, names[index - 1]);
            });
        }
    }
    return [...found.values()];
}

export function sqlEditReferences(
    selection: SqlSelection,
    syntax: SqlSyntax,
    ...texts: string[]
): SchemaReference[] {
    const {statements} = statementsAround(selection, syntax);
    return schemaReferences([...statements.map((statement) => statement.text), ...texts]);
}

// A fence line: three or more backticks or tildes, then an optional language tag.
const FENCE_LINE = /^[ \t]*(`{3,}|~{3,})[ \t]*([\w+#.-]*)[ \t]*\r?$/gm;
// A fenced block on one line, for example "```sql SELECT 1```". No statement starts
// with one of these tags, so a first word that is not a tag belongs to the SQL.
const ONE_LINE_FENCE =
    /^(`{3,}|~{3,})(?:(?:[\w+-]*sql|sqlite|postgres|mariadb|oracle|duckdb|clickhouse|snowflake|bigquery|redshift|db2)[ \t]+)?[ \t]*([^\r\n]*?)(`{3,}|~{3,})$/i;
// The start of an SQL comment or string. A quote after a letter is an
// apostrophe, except after a string prefix such as E or N.
const SQL_TEXT_START = /--[^\n]*|\/\*|\$(?:[a-z_]\w*)?\$|(?<!\w)(?:[enbx]|u&)?'/gi;

/** Whether `text` stops inside an SQL string or block comment. */
function endsInsideSqlText(text: string, rest: string): boolean {
    let from = 0;
    for (;;) {
        SQL_TEXT_START.lastIndex = from;
        const start = SQL_TEXT_START.exec(text);
        if (!start) return false;
        from = SQL_TEXT_START.lastIndex;
        const [opener] = start;
        if (opener.startsWith('--')) continue;
        const closer = opener === '/*' ? '*/' : opener.endsWith("'") ? "'" : opener;
        let end = text.indexOf(closer, from);
        while (end >= 0 && closer === "'") {
            if (
                opener.toLowerCase() === "e'" &&
                /(?:^|[^\\])(?:\\\\)*\\$/.test(text.slice(from, end))
            ) {
                end = text.indexOf(closer, end + 1);
            } else if (text[end + 1] === "'") {
                end = text.indexOf(closer, end + 2);
            } else break;
        }
        // Prose before a fenced example may mention an unmatched delimiter.
        if (end < 0) return rest.includes(closer);
        from = end + closer.length;
    }
}

/**
 * Returns the SQL blocks of a model reply.
 *
 * Models often put the SQL in a Markdown fence, with a dialect tag or with
 * prose around it. The text in the fenced blocks is the SQL. Text outside the
 * blocks is prose and is not returned. A reply with no fence is one block.
 */
export function sqlEditBlocks(response: string): string[] {
    const text = response.trim();
    const oneLine = ONE_LINE_FENCE.exec(text);
    if (oneLine && oneLine[1][0] === oneLine[3][0] && oneLine[3].length >= oneLine[1].length) {
        return [oneLine[2].trim()].filter(Boolean);
    }

    const blocks: string[] = [];
    let open: {marker: string; end: number} | null = null;
    for (const line of text.matchAll(FENCE_LINE)) {
        const [raw, marker, tag] = line;
        const start = line.index;
        if (!open) {
            // Not a fence: a line of a string in a reply that is only SQL.
            if (!blocks.length && endsInsideSqlText(text.slice(0, start), text.slice(start)))
                return [text];
            open = {marker, end: start + raw.length};
        } else if (marker[0] === open.marker[0] && marker.length >= open.marker.length && !tag) {
            blocks.push(text.slice(open.end, start));
            open = null;
        }
    }
    // The reply stopped before the closing fence.
    if (open) blocks.push(text.slice(open.end));
    return (blocks.length ? blocks : [text]).map((block) => block.trim()).filter(Boolean);
}

export interface SqlEditProposal {
    /** The SQL to choose from: each block and, after them, all blocks together. */
    options: string[];
    choice: number;
}

/** Ignore spacing between tokens and one final delimiter, never inside a literal. */
function comparableSql(sql: string, syntax: SqlSyntax): string {
    const options = optionsFor(syntax);
    const state = {delimiter: ';', lineLeading: false};
    let normalized = '';
    let space = false;
    for (let i = 0; i < sql.length;) {
        const token = scanToken(sql, i, options, state);
        if (!token) break;
        const end = i + token.length;
        if (token.kind === 'whitespace' || token.kind === 'eoln') {
            space = true;
        } else if (token.kind !== 'delimiter' || end !== sql.length) {
            if (space && normalized) normalized += ' ';
            normalized += sql.slice(i, end);
            space = false;
        }
        i = end;
    }
    return normalized;
}

function joinStatements(blocks: string[], syntax: SqlSyntax): string {
    const options = optionsFor(syntax);
    return blocks
        .map((sql, index) => {
            if (
                index === blocks.length - 1 ||
                terminatorIndex(sql, syntax) >= 0 ||
                (options.goDelimiter && /^\s*GO\s*$/i.test(sql.split('\n').at(-1)!)) ||
                (options.slashDelimiter && /(?:^|\n)[ \t]*\/$/.test(sql))
            )
                return sql;
            return sql + (endsInsideLineComment(sql, options) ? '\n;' : ';');
        })
        .join('\n\n');
}

/**
 * The SQL a reply offers for the selection, or null when it has none.
 *
 * Several blocks can be alternatives, a query with the index it needs, or one
 * script split in parts. Only the user can tell, so each block stays separate.
 */
export function sqlEditProposal(
    selection: SqlSelection,
    response: string,
    syntax: SqlSyntax,
): SqlEditProposal | null {
    const all = sqlEditBlocks(response);
    if (!all.length) return null;
    let blocks = all;
    if (all.length > 1) {
        const original = comparableSql(selection.sql.trim(), syntax);
        const echoes = all.map((block) => comparableSql(block, syntax) === original);
        // An unchanged query can belong with a separate index statement.
        if (echoes.every(Boolean)) blocks = all.slice(0, 1);
        else if (echoes[0] && /^before\s*:[\s\S]*\nafter\s*:/im.test(response))
            blocks = all.slice(1);
    }
    const options = blocks.length > 1 ? [...blocks, joinStatements(blocks, syntax)] : blocks;
    const script = splitStatements(selection.sql, syntax).length > 1;
    return {
        options: options.map((sql) => matchTerminator(selection, sql, syntax)),
        choice: script ? options.length - 1 : 0,
    };
}
