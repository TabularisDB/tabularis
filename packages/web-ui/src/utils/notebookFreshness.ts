import type {QueryResult} from '@/types/editor';
import type {CellExecutionEntry, NotebookCell, NotebookParam} from '@/types/notebook';
import type {NotebookConnectionTarget} from './notebookCellConnection';
import type {PlannedCell} from './notebookExecutionPlan';
import {resolveParams} from './notebookParams';
import {extractCellReferences} from './notebookVariables';
import type {SqlSyntax} from './sqlSyntax';

/** Where and how one cell runs: what changes its result, apart from its SQL. */
export interface NotebookRunContext {
    connectionId: string;
    /** `connectionSettings` of that connection. It keeps its id when these change. */
    settings: string;
    syntax?: SqlSyntax;
    dialectFingerprint: string;
    /** The schema or database of a cell that has none of its own. */
    fallbackSchema?: string | null;
    limit: number;
    /** The connection is deleted or not open, so its dialect and schema are unknown. */
    unavailable?: boolean;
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
// A failed run has no result, so its history entry is the key.
const runInputs = new WeakMap<QueryResult | CellExecutionEntry, RunInputs>();

/** The inputs of the run that produced the result or the error a cell shows. */
function displayedRunInputs(cell: NotebookCell): RunInputs | undefined {
    if (cell.result) return runInputs.get(cell.result);
    // The history has the newest run first, but the user can restore an older one.
    const entry =
        cell.error &&
        cell.history?.find(
            ({query, error}) => error === cell.error && query === cell.content.trim(),
        );
    return entry ? runInputs.get(entry) : undefined;
}

/** The SQL syntax recorded when the cell's displayed output ran, if any. */
export function displayedRunSyntax(cell: NotebookCell): SqlSyntax | undefined {
    return displayedRunInputs(cell)?.syntax;
}

export function notebookRunContext({
    target,
    settings,
    resultPageSize,
}: {
    target: NotebookConnectionTarget;
    settings: string;
    resultPageSize: number;
}): NotebookRunContext {
    const requestedLimit = Math.floor(resultPageSize);
    return {
        connectionId: target.connectionId,
        settings,
        syntax: target.syntax,
        dialectFingerprint: target.dialectFingerprint,
        fallbackSchema: target.fallbackSchema,
        limit: Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 100,
        unavailable: !!target.problem,
    };
}

/** Remember the inputs of a run: by its result, or by its history entry when it failed. */
export function recordNotebookRunInputs(
    output: QueryResult | CellExecutionEntry,
    node: NotebookRunNode,
    inputs: NotebookCell[],
    context: NotebookRunContext,
): void {
    runInputs.set(output, {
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
 * source, resolved SQL, connection and its settings, database, dialect, row limit
 * and the exact prerequisite results. `context` is the context of this cell.
 */
export function matchesNotebookRunInputs(
    node: NotebookRunNode,
    cells: NotebookCell[],
    context: NotebookRunContext,
): boolean {
    const prior = displayedRunInputs(node.cell);
    if (!prior || context.unavailable) return false;
    return (
        node.cell.id === prior.cellId &&
        node.cell.content === prior.sourceSql &&
        context.connectionId === prior.connectionId &&
        context.settings === prior.settings &&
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
 * The context to compare a displayed output with. Closing a connection does not
 * change its data, so the output is then read with the dialect and schema of its run.
 */
function comparedContext(cell: NotebookCell, context: NotebookRunContext): NotebookRunContext {
    const prior = context.unavailable && displayedRunInputs(cell);
    if (!prior) return context;
    const {syntax, dialectFingerprint, fallbackSchema} = prior;
    return {...context, syntax, dialectFingerprint, fallbackSchema, unavailable: false};
}

/**
 * Ids of SQL cells whose displayed result or error no longer matches the current inputs,
 * directly or through an explicit cell reference. Never sends a query.
 */
export function findOutdatedNotebookResults({
    cells,
    params,
    contextFor,
}: {
    cells: NotebookCell[];
    params: NotebookParam[];
    /** Each cell can run on its own connection. */
    contextFor: (cell: NotebookCell) => NotebookRunContext;
}): Set<string> {
    const nodes = new Map<
        number,
        NotebookRunNode & {paramErrors: number; context: NotebookRunContext}
    >();
    const nodeAt = (index: number) => {
        const known = nodes.get(index);
        if (known) return known;
        const cell = cells[index];
        const context = comparedContext(cell, contextFor(cell));
        const {syntax, fallbackSchema} = context;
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
                : [
                      ...new Set(
                          extractCellReferences(sql, syntax, cells).map((ref) => ref.cellIndex),
                      ),
                  ],
            paramErrors: errors.length,
            context,
        };
        nodes.set(index, node);
        return node;
    };

    // The prerequisites of a cell whose recorded inputs match the ones it has
    // now, or null when they differ. Prerequisites are checked by isCurrent.
    const matchingPrerequisites = (index: number): number[] | null => {
        // Without recorded inputs there is nothing to compare: skip preparing the SQL.
        if (!displayedRunInputs(cells[index])) return null;
        const node = nodeAt(index);
        return node.paramErrors === 0 && matchesNotebookRunInputs(node, cells, node.context)
            ? node.prerequisites
            : null;
    };

    // The same for a cell that must have a usable result.
    const ownPrerequisites = (index: number): number[] | null => {
        const cell = cells[index];
        if (!cell || cell.type !== 'sql' || !cell.result || cell.error || cell.isLoading) {
            return null;
        }
        return matchingPrerequisites(index);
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

    // An error is outdated when a run now would use other inputs. An error
    // without a recorded run was raised before the query was sent.
    const isErrorOutdated = (index: number) =>
        !!displayedRunInputs(cells[index]) && !matchingPrerequisites(index)?.every(isCurrent);

    const outdated = new Set<string>();
    cells.forEach((cell, index) => {
        if (cell.type !== 'sql' || cell.isLoading) return;
        if (cell.result ? !isCurrent(index) : cell.error && isErrorOutdated(index)) {
            outdated.add(cell.id);
        }
    });
    return outdated;
}
