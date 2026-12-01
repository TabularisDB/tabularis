import type {NotebookCell, NotebookState} from '@/types/notebook';
import {resolveParams} from './notebookParams';
import {extractCellReferences} from './notebookVariables';
import type {DialectInput} from './sqlSplitter';

export interface NotebookExecutionContext {
    connectionId: string;
    schema: string | null | undefined;
    dialect: DialectInput;
    pageSize: number;
}

export interface NotebookExecutionSnapshot {
    revision: symbol;
    inputs: string;
    dependencies: Array<{id: string | undefined; revision: symbol | undefined}>;
}

export function notebookExecutionInputs(
    cell: NotebookCell,
    state: NotebookState,
    context: NotebookExecutionContext,
) {
    const source = cell.content.trim();
    const params = state.params ?? [];
    const prepared =
        params.length && (source.includes('@') || source.includes('${'))
            ? resolveParams(source, params, context.dialect)
            : {sql: source, errors: []};
    return {
        prepared,
        signature: JSON.stringify([
            source,
            context.connectionId,
            cell.schema || context.schema || null,
            context.pageSize,
            prepared.sql,
            prepared.errors,
        ]),
        references: extractCellReferences(prepared.sql),
    };
}

function matchesNotebookExecution(
    cell: NotebookCell,
    state: NotebookState,
    context: NotebookExecutionContext,
    snapshot: NotebookExecutionSnapshot,
    isDependencyCurrent: (dependency: NotebookCell) => boolean,
): boolean {
    const {signature, references} = notebookExecutionInputs(cell, state, context);
    return (
        snapshot.inputs === signature &&
        snapshot.dependencies.length === references.length &&
        references.every(({cellIndex}, index) => {
            const dependency = state.cells[cellIndex];
            const previous = snapshot.dependencies[index];
            return (
                dependency?.type === 'sql' &&
                !dependency.isDisabled &&
                !dependency.isLoading &&
                !dependency.error &&
                previous.id === dependency.id &&
                previous.revision === dependency.executionSnapshot?.revision &&
                isDependencyCurrent(dependency)
            );
        })
    );
}

export function captureNotebookExecution(
    cell: NotebookCell,
    state: NotebookState,
    context: NotebookExecutionContext,
): NotebookExecutionSnapshot {
    const {signature, references} = notebookExecutionInputs(cell, state, context);
    return {
        revision: Symbol(),
        inputs: signature,
        dependencies: references.map(({cellIndex}) => {
            const dependency = state.cells[cellIndex];
            return {id: dependency?.id, revision: dependency?.executionSnapshot?.revision};
        }),
    };
}

export function findOutdatedNotebookResults(
    state: NotebookState,
    context: NotebookExecutionContext,
): Set<string> {
    const currentById = new Map<string, boolean>();
    const visiting = new Set<string>();

    const isCurrent = (cell: NotebookCell): boolean => {
        const known = currentById.get(cell.id);
        if (known !== undefined) return known;
        if (visiting.has(cell.id)) return false;
        const snapshot = cell.executionSnapshot;
        if (!cell.result || !snapshot) return false;
        visiting.add(cell.id);
        const current = matchesNotebookExecution(cell, state, context, snapshot, isCurrent);
        visiting.delete(cell.id);
        currentById.set(cell.id, current);
        return current;
    };

    return new Set(
        state.cells
            .filter((cell) => cell.type === 'sql' && cell.result && !isCurrent(cell))
            .map(({id}) => id),
    );
}

export function isNotebookExecutionCurrent(
    cell: NotebookCell,
    state: NotebookState,
    context: NotebookExecutionContext,
    snapshot: NotebookExecutionSnapshot,
): boolean {
    const outdated = findOutdatedNotebookResults(state, context);
    return matchesNotebookExecution(
        cell,
        state,
        context,
        snapshot,
        (dependency) => !!dependency.result && !outdated.has(dependency.id),
    );
}

export function withCurrentNotebookResults(
    cells: NotebookCell[],
    outdated: ReadonlySet<string>,
): NotebookCell[] {
    return cells.map((cell) =>
        cell.isLoading || outdated.has(cell.id) ? {...cell, result: null} : cell,
    );
}
