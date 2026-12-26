import type {NotebookCell, NotebookParam} from '@/types/notebook';
import {extractCellReferences} from './notebookVariables';
import {extractParamReferences} from './notebookParams';
import type {DialectInput} from './sqlSplitter';

/**
 * Dependency inspection for notebook cells. It only reads notebook syntax
 * through the shared reference extractors (`extractCellReferences`,
 * `extractParamReferences`), so it works without a live connection and never
 * interprets dependency syntax on its own. Named `{{alias}}` references are
 * looked up in the notebook's cells, like positional `{{cell_N}}` ones.
 */

export interface CellIdentity {
    cellId: string;
    /** Zero-based position in the notebook. */
    cellIndex: number;
    /** Display name, when the cell has one. */
    name?: string;
}

/**
 * Why an existing referenced cell cannot provide a result (a position with no
 * cell at all is a separate `missing` dependency):
 * - `markdown`: the position holds a Markdown cell, which has no result.
 * - `self`: the cell references itself.
 */
export type InvalidTargetReason = 'markdown' | 'self';

export type CellDependency =
    | {kind: 'cell'; target: CellIdentity; disabled: boolean; occurrences: number}
    | {kind: 'missing'; position: number; occurrences: number}
    /** A named reference that no cell, or more than one cell, has as its alias. */
    | {kind: 'unknownAlias'; reference: string; occurrences: number}
    | {kind: 'invalid'; target: CellIdentity; reason: InvalidTargetReason; occurrences: number};

export interface ParamDependency {
    name: string;
    /** False when the notebook defines no parameter with this name. */
    defined: boolean;
    occurrences: number;
}

export interface CellDependencies {
    cell: CellIdentity;
    /** Direct cell references, in order of first appearance in the SQL. */
    uses: CellDependency[];
    /** Referenced notebook parameters, in order of first appearance. */
    params: ParamDependency[];
    /** SQL cells that reference this cell directly, in notebook order. */
    usedBy: CellIdentity[];
    /**
     * A reference cycle reachable from this cell, as the cells along it with the
     * first cell repeated at the end, or null. A cycle means the chain can never
     * be fully resolved, so the inspector reports it rather than a valid chain.
     */
    cycle: CellIdentity[] | null;
}

/** Turns a cell's SQL into what runs, e.g. with the notebook parameters filled in. */
export type PrepareSql = (sql: string, cell: NotebookCell) => string;
/** One SQL syntax for every cell, or the syntax of the connection each cell runs on. */
export type CellDialect = DialectInput | ((cell: NotebookCell) => DialectInput);
const keepSql: PrepareSql = (sql) => sql;

function identity(cells: NotebookCell[], index: number): CellIdentity {
    const cell = cells[index];
    return {cellId: cell.id, cellIndex: index, ...(cell.name ? {name: cell.name} : {})};
}

/**
 * Distinct referenced positions of a SQL cell, with their counts, in order of
 * first appearance. A named reference no single cell answers to is keyed by
 * the reference as written.
 */
function referencedPositions(
    cells: NotebookCell[],
    index: number,
    dialect?: CellDialect,
    prepare: PrepareSql = keepSql,
): Map<number | string, number> {
    const positions = new Map<number | string, number>();
    const cell = cells[index];
    if (cell.type !== 'sql') return positions;
    const syntax = typeof dialect === 'function' ? dialect(cell) : dialect;
    for (const ref of extractCellReferences(prepare(cell.content, cell), syntax, cells)) {
        const key = ref.cellIndex < 0 && ref.alias !== undefined ? ref.match : ref.cellIndex;
        positions.set(key, (positions.get(key) ?? 0) + 1);
    }
    return positions;
}

/** Positions of valid SQL targets a cell depends on (graph edges). */
function validEdges(
    cells: NotebookCell[],
    index: number,
    dialect?: CellDialect,
    prepare?: PrepareSql,
): number[] {
    return [...referencedPositions(cells, index, dialect, prepare).keys()].filter(
        (target): target is number =>
            typeof target === 'number' && target !== index && cells[target]?.type === 'sql',
    );
}

/**
 * First reference cycle reachable from `start`, following valid edges
 * depth-first in reference order. Self-references are reported as invalid
 * targets instead, so they are not treated as cycles here.
 */
function findCycle(cells: NotebookCell[], start: number, dialect?: CellDialect): number[] | null {
    const state = new Map<number, 'active' | 'done'>();
    const path: number[] = [];

    const visit = (index: number): number[] | null => {
        state.set(index, 'active');
        path.push(index);
        for (const next of validEdges(cells, index, dialect)) {
            const seen = state.get(next);
            if (seen === 'active') {
                return [...path.slice(path.indexOf(next)), next];
            }
            if (seen === undefined) {
                const cycle = visit(next);
                if (cycle) return cycle;
            }
        }
        path.pop();
        state.set(index, 'done');
        return null;
    };

    return visit(start);
}

/**
 * Direct incoming and outgoing dependencies of the SQL cell `cellId`, or null
 * when no SQL cell has that id.
 */
export function inspectCellDependencies(
    cells: NotebookCell[],
    cellId: string,
    params: NotebookParam[] = [],
    dialect?: CellDialect,
): CellDependencies | null {
    const index = cells.findIndex((c) => c.id === cellId);
    if (index === -1 || cells[index].type !== 'sql') return null;
    const cell = cells[index];

    const uses: CellDependency[] = [];
    for (const [position, occurrences] of referencedPositions(cells, index, dialect)) {
        if (typeof position === 'string') {
            uses.push({kind: 'unknownAlias', reference: position, occurrences});
            continue;
        }
        const target = cells[position];
        if (!target) {
            uses.push({kind: 'missing', position: position + 1, occurrences});
        } else if (position === index) {
            uses.push({
                kind: 'invalid',
                target: identity(cells, position),
                reason: 'self',
                occurrences,
            });
        } else if (target.type !== 'sql') {
            uses.push({
                kind: 'invalid',
                target: identity(cells, position),
                reason: 'markdown',
                occurrences,
            });
        } else {
            uses.push({
                kind: 'cell',
                target: identity(cells, position),
                disabled: !!target.isDisabled,
                occurrences,
            });
        }
    }

    const defined = new Set(params.map((p) => p.name));
    const paramCounts = new Map<string, number>();
    for (const ref of extractParamReferences(
        cell.content,
        typeof dialect === 'function' ? dialect(cell) : dialect,
    )) {
        paramCounts.set(ref.name, (paramCounts.get(ref.name) ?? 0) + 1);
    }
    const paramDeps = [...paramCounts].map(([name, occurrences]) => ({
        name,
        defined: defined.has(name),
        occurrences,
    }));

    const usedBy: CellIdentity[] = [];
    cells.forEach((_, otherIndex) => {
        if (otherIndex !== index && referencedPositions(cells, otherIndex, dialect).has(index)) {
            usedBy.push(identity(cells, otherIndex));
        }
    });

    const cycle = findCycle(cells, index, dialect);

    return {
        cell: identity(cells, index),
        uses,
        params: paramDeps,
        usedBy,
        cycle: cycle ? cycle.map((i) => identity(cells, i)) : null,
    };
}

/** Ids of the SQL cells that cell `index` reads, in the SQL that runs. */
export function referencedCellIds(
    cells: NotebookCell[],
    index: number,
    dialect?: CellDialect,
    prepare?: PrepareSql,
): string[] {
    return validEdges(cells, index, dialect, prepare).map((input) => cells[input].id);
}

/**
 * Ids of the given cells whose output was built, at any level, from a
 * referenced cell that loaded only part of its rows: a reference reads the
 * loaded rows, so the output may differ from a run on the whole result.
 */
export function findCellsWithPartialInputs(
    cells: NotebookCell[],
    cellIds: Iterable<string>,
    isPartial: (cell: NotebookCell) => boolean,
    dialect?: CellDialect,
    /** A reference can come from a parameter, so edges are read from the SQL that runs. */
    prepare?: PrepareSql,
): Set<string> {
    const memo = new Map<number, boolean>();
    // Whether the output of cell `index` was built from fewer rows than exist.
    const partial = (index: number): boolean => {
        const known = memo.get(index);
        if (known !== undefined) return known;
        memo.set(index, false);
        const value =
            isPartial(cells[index]) || validEdges(cells, index, dialect, prepare).some(partial);
        memo.set(index, value);
        return value;
    };
    const ids = new Set(cellIds);
    const found = new Set<string>();
    cells.forEach((cell, index) => {
        if (!ids.has(cell.id) || cell.type !== 'sql') return;
        if (validEdges(cells, index, dialect, prepare).some(partial)) found.add(cell.id);
    });
    return found;
}

/**
 * Ids of the given cells whose output was built from a referenced cell that
 * changed since: one that ran again later, or whose own output is outdated.
 * References are followed through every level; a reference cycle, which the
 * notebook refuses to run, ends the walk instead of looping.
 */
export function findCellsWithOutdatedInputs(
    cells: NotebookCell[],
    cellIds: Iterable<string>,
    isOwnOutputOutdated: (cell: NotebookCell) => boolean,
    dialect?: CellDialect,
    /** A reference can come from a parameter, so edges are read from the SQL that runs. */
    prepare?: PrepareSql,
): Set<string> {
    const ranAt = (index: number) => cells[index].history?.[0]?.timestamp ?? 0;
    const memo = new Map<number, boolean>();
    // Whether the output of cell `index` no longer reflects its own inputs.
    const outdated = (index: number): boolean => {
        const known = memo.get(index);
        if (known !== undefined) return known;
        memo.set(index, false);
        const value =
            isOwnOutputOutdated(cells[index]) ||
            validEdges(cells, index, dialect, prepare).some(
                (input) => ranAt(input) > ranAt(index) || outdated(input),
            );
        memo.set(index, value);
        return value;
    };
    const ids = new Set(cellIds);
    const found = new Set<string>();
    cells.forEach((cell, index) => {
        if (!ids.has(cell.id) || cell.type !== 'sql' || !cell.history?.length) return;
        const inputs = validEdges(cells, index, dialect, prepare);
        if (inputs.some((input) => ranAt(input) > ranAt(index) || outdated(input))) {
            found.add(cell.id);
        }
    });
    return found;
}
