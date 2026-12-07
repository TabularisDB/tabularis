import type {QueryResult} from '@/types/editor';
import type {NotebookCell, NotebookParam} from '@/types/notebook';
import type {PlannedCell} from './notebookExecutionPlan';
import {resolveParams} from './notebookParams';
import {extractCellReferences} from './notebookVariables';
import type {SqlSyntax} from './sqlSyntax';

/** Execution settings that change what a query returns, apart from its SQL. */
export interface NotebookRunContext {
    connectionId: string;
    dialectFingerprint: string;
    limit: number;
}

/** The part of a planned cell that decides whether its output is current. */
export type NotebookRunNode = Pick<PlannedCell, 'cell' | 'sql' | 'schema' | 'prerequisites'>;

interface RunInputs extends NotebookRunContext {
    cellId: string;
    sourceSql: string;
    sql: string;
    schema: string | null | undefined;
    prerequisites: Array<{id: string; result: NotebookCell['result']}>;
}

// The notebook store keeps results in memory across tab remounts. Results are
// not saved to disk, so every result in memory came from a recorded run.
const runInputs = new WeakMap<QueryResult, RunInputs>();

export function notebookRunContext({
    connectionId,
    resultPageSize,
    syntax,
    variableOptions,
}: {
    connectionId: string;
    resultPageSize: number;
    syntax: SqlSyntax;
    variableOptions: {
        identifierQuote?: unknown;
        escapeBackslashes?: unknown;
        backslashLiterals?: unknown;
        booleanLiterals?: unknown;
    };
}): NotebookRunContext {
    const requestedLimit = Math.floor(resultPageSize);
    const {identifierQuote, escapeBackslashes, backslashLiterals, booleanLiterals} =
        variableOptions;
    return {
        connectionId,
        limit: Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 100,
        dialectFingerprint: JSON.stringify([
            syntax.dialect,
            syntax.options,
            identifierQuote,
            escapeBackslashes,
            backslashLiterals,
            booleanLiterals,
        ]),
    };
}

/** Remember the inputs that produced `result`, after it is applied to the cell. */
export function recordNotebookRunInputs(
    result: QueryResult,
    node: NotebookRunNode,
    inputs: NotebookCell[],
    context: NotebookRunContext,
): void {
    runInputs.set(result, {
        ...context,
        cellId: node.cell.id,
        sourceSql: node.cell.content,
        sql: node.sql,
        schema: node.schema,
        prerequisites: node.prerequisites.map((index) => ({
            id: inputs[index].id,
            result: inputs[index].result,
        })),
    });
}

/**
 * Whether the cell's result came from the same inputs as a run now would use:
 * source, resolved SQL, connection, database, dialect, row limit and the exact
 * prerequisite results.
 */
export function matchesNotebookRunInputs(
    node: NotebookRunNode,
    cells: NotebookCell[],
    context: NotebookRunContext,
): boolean {
    const prior = node.cell.result && runInputs.get(node.cell.result);
    if (!prior) return false;
    return (
        node.cell.id === prior.cellId &&
        node.cell.content === prior.sourceSql &&
        context.connectionId === prior.connectionId &&
        node.schema === prior.schema &&
        node.sql === prior.sql &&
        context.dialectFingerprint === prior.dialectFingerprint &&
        context.limit === prior.limit &&
        node.prerequisites.length === prior.prerequisites.length &&
        node.prerequisites.every(
            (index, i) =>
                prior.prerequisites[i].id === cells[index]?.id &&
                prior.prerequisites[i].result === cells[index]?.result,
        )
    );
}

/**
 * Ids of SQL cells whose displayed result no longer matches the current inputs,
 * directly or through an explicit cell reference. Never sends a query.
 */
export function findOutdatedNotebookResults({
    cells,
    params,
    syntax,
    fallbackSchema,
    context,
}: {
    cells: NotebookCell[];
    params: NotebookParam[];
    syntax?: SqlSyntax;
    fallbackSchema: string | null | undefined;
    context: NotebookRunContext;
}): Set<string> {
    const nodes = new Map<number, NotebookRunNode & {paramErrors: number}>();
    const nodeAt = (index: number) => {
        const known = nodes.get(index);
        if (known) return known;
        const cell = cells[index];
        const source = cell.content.trim();
        const {sql, errors} = params.length
            ? resolveParams(source, params, syntax)
            : {sql: source, errors: []};
        const node = {
            cell,
            sql,
            schema: cell.schema || fallbackSchema || undefined,
            prerequisites: errors.length
                ? []
                : [...new Set(extractCellReferences(sql, syntax).map((ref) => ref.cellIndex))],
            paramErrors: errors.length,
        };
        nodes.set(index, node);
        return node;
    };

    // The prerequisites of a cell whose own inputs match, or null when its own
    // result is not current. Prerequisites are checked by isCurrent.
    const ownPrerequisites = (index: number): number[] | null => {
        const cell = cells[index];
        if (!cell || cell.type !== 'sql' || !cell.result || cell.error || cell.isLoading) {
            return null;
        }
        // Without recorded inputs there is nothing to compare: skip preparing the SQL.
        if (!runInputs.has(cell.result)) return null;
        const node = nodeAt(index);
        return node.paramErrors === 0 && matchesNotebookRunInputs(node, cells, context)
            ? node.prerequisites
            : null;
    };

    const current = new Map<number, boolean>();
    const visiting = new Set<number>();
    // A depth-first walk with an explicit stack: a long chain of references
    // must not exhaust the call stack while the notebook renders.
    const isCurrent = (start: number): boolean => {
        const stack: Array<{index: number; prerequisites: number[]; next: number}> = [];
        // The result of `index` when it is known now, else undefined after
        // pushing it onto the stack.
        const enter = (index: number): boolean | undefined => {
            const known = current.get(index);
            if (known !== undefined) return known;
            // A reference cycle has no current output.
            if (visiting.has(index)) return false;
            const prerequisites = ownPrerequisites(index);
            if (!prerequisites) {
                current.set(index, false);
                return false;
            }
            visiting.add(index);
            stack.push({index, prerequisites, next: 0});
            return undefined;
        };

        let last = enter(start);
        while (stack.length) {
            const frame = stack[stack.length - 1];
            const done =
                last === false ? false : frame.next >= frame.prerequisites.length ? true : null;
            if (done === null) {
                last = enter(frame.prerequisites[frame.next++]);
                continue;
            }
            stack.pop();
            visiting.delete(frame.index);
            current.set(frame.index, done);
            last = done;
        }
        return last ?? false;
    };

    const outdated = new Set<string>();
    cells.forEach((cell, index) => {
        if (cell.type === 'sql' && cell.result && !cell.isLoading && !isCurrent(index)) {
            outdated.add(cell.id);
        }
    });
    return outdated;
}
