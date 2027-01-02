import type {NotebookCell, NotebookRunMode} from '@/types/notebook';
import type {ParamError, resolveParams} from './notebookParams';
import {findCellsByAlias} from './notebookAlias';
import {extractCellReferences, type CellReferenceToken} from './notebookVariables';
import type {SqlSyntax} from './sqlSyntax';

export type NotebookRunRequest =
    {mode: 'all'} | {mode: 'cell' | 'affected' | 'above' | 'below'; cellId: string};

export type NotebookRunRange = 'above' | 'below';

export interface PlannedCell {
    cell: NotebookCell;
    index: number;
    sql: string;
    paramErrors: ParamError[];
    schema: string | null | undefined;
    /** The connection this cell runs on. */
    connectionId: string;
    databaseLane: string;
    canRunInParallel: boolean;
    references: CellReferenceToken[];
    prerequisites: number[];
}

export type PlanIssue =
    | {kind: 'self'; index: number}
    | {kind: 'cycle'; path: number[]}
    /** Run above/below: a target reads a cell outside the range that would have to run. */
    | {kind: 'outsideRange'; index: number; prerequisite: number}
    | {
          kind: 'missing' | 'duplicate' | 'disabled' | 'unsupported';
          index: number;
          reference: string;
      };

export interface NotebookExecutionPlan {
    mode: NotebookRunMode;
    cells: NotebookCell[];
    nodes: ReadonlyMap<number, PlannedCell>;
    steps: PlannedCell[];
    skipped: number;
}

type PlanResult =
    | {kind: 'invalid'; issues: PlanIssue[]; targetCount: number}
    | {kind: 'ready'; plan: NotebookExecutionPlan};

function isSqlCell(cell: NotebookCell): boolean {
    return cell.type === 'sql' && cell.content.trim() !== '';
}

/** The non-empty SQL cells strictly before or after `index`, disabled ones included. */
function rangeIndices(cells: NotebookCell[], index: number, range: NotebookRunRange): number[] {
    const indices: number[] = [];
    const [start, end] = range === 'above' ? [0, index] : [index + 1, cells.length];
    for (let i = start; i < end; i++) if (isSqlCell(cells[i])) indices.push(i);
    return indices;
}

/**
 * The first and last enabled, non-empty SQL cells (-1 when there is none).
 * Run above from cell `i` has a target when `first < i`; Run below when `last > i`.
 */
export function runnableCellBounds(cells: NotebookCell[]): {first: number; last: number} {
    let first = -1;
    let last = -1;
    cells.forEach((cell, index) => {
        if (!isSqlCell(cell) || cell.isDisabled) return;
        if (first < 0) first = index;
        last = index;
    });
    return {first, last};
}

// Only numeric literals with optional aliases. Even a plain projection may
// evaluate a sequence, a view, a virtual table, or a server-side policy.
const projection = '[0-9]+(?:\\.[0-9]+)?(?:\\s+AS\\s+[a-z_][a-z_0-9]*)?';
const constantSelect = new RegExp(
    `^SELECT\\s+${projection}(?:\\s*,\\s*${projection})*\\s*;?$`,
    'i',
);

export function isEffectFreeNotebookQuery(sql: string, syntax?: SqlSyntax): boolean {
    return (
        !!syntax &&
        !syntax.declared &&
        (syntax.dialect === 'postgres' ||
            syntax.dialect === 'mysql' ||
            syntax.dialect === 'sqlite' ||
            syntax.dialect === 'mssql' ||
            syntax.dialect === 'oracle') &&
        constantSelect.test(sql.trim())
    );
}

const MAX_CYCLE_DIAGNOSTICS = 20;

/** Where and how one SQL cell runs. */
export interface NotebookCellTarget {
    connectionId: string;
    fallbackSchema?: string | null;
    schemaIsDatabase?: boolean;
    syntax?: SqlSyntax;
    /** Whether `{{alias}}` references can be expanded on this connection. */
    namedReferences?: boolean;
}

/** Validate the requested subgraph, even through prerequisites with usable output. */
export function buildNotebookExecutionPlan({
    cells,
    request,
    prepare,
    fallbackSchema,
    connectionId = '',
    schemaIsDatabase = false,
    syntax,
    namedReferences = true,
    targetFor,
    canReuse = () => false,
}: {
    cells: NotebookCell[];
    request: NotebookRunRequest;
    prepare: (
        sql: string,
        cell: NotebookCell,
    ) => Pick<ReturnType<typeof resolveParams>, 'sql' | 'errors'>;
    fallbackSchema?: string | null;
    connectionId?: string;
    schemaIsDatabase?: boolean;
    syntax?: SqlSyntax;
    /**
     * Whether `{{alias}}` references can be expanded for this driver (see
     * `supportsNamedResultReferences`); when not, each one is reported.
     */
    namedReferences?: boolean;
    /**
     * The connection, default schema and syntax of one cell. Omitted, every
     * cell uses `connectionId`, `fallbackSchema`, `schemaIsDatabase` and `syntax`.
     */
    targetFor?: (cell: NotebookCell) => NotebookCellTarget;
    canReuse?: (node: PlannedCell, cells: NotebookCell[]) => boolean;
}): PlanResult {
    const snapshot = cells.map((cell) => ({...cell}));
    const nodes = new Map<number, PlannedCell>();
    const notebookTarget: NotebookCellTarget = {
        connectionId,
        fallbackSchema,
        schemaIsDatabase,
        syntax,
        namedReferences,
    };
    const cellTargets = snapshot.map((cell) =>
        isSqlCell(cell) ? (targetFor?.(cell) ?? notebookTarget) : undefined,
    );
    // With an unresolved default database, an unqualified query could share
    // any explicit target. Keep the whole connection in one lane in that case.
    const unresolvedConnections = new Set<string>();
    cellTargets.forEach((target, index) => {
        if (target && !target.fallbackSchema && !snapshot[index].schema) {
            unresolvedConnections.add(target.connectionId);
        }
    });
    const consumers = new Map<number, number[]>();

    snapshot.forEach((cell, index) => {
        const target = cellTargets[index];
        if (!target) return;
        const {sql, errors} = prepare(cell.content.trim(), cell);
        const references = extractCellReferences(sql, target.syntax, snapshot);
        const referencedIndices = [
            ...new Set(references.map((ref) => ref.cellIndex).filter((i) => i >= 0)),
        ];
        // A parameter error is reported without resolving this cell's inputs.
        // Keep its reverse edges so Run affected still reports the failed consumer.
        const prerequisites = errors.length ? [] : referencedIndices;
        const schema = cell.schema || target.fallbackSchema || undefined;
        const useDatabaseLanes =
            !!target.schemaIsDatabase && !unresolvedConnections.has(target.connectionId);
        nodes.set(index, {
            cell,
            index,
            sql,
            paramErrors: errors,
            schema,
            connectionId: target.connectionId,
            // Some servers fold database names. Case variants never grant
            // permission to overlap when the server's case rules are unknown.
            // Two connections never share a lane.
            databaseLane: JSON.stringify([
                target.connectionId,
                useDatabaseLanes ? schema?.toLowerCase() : null,
            ]),
            canRunInParallel: !!cell.isParallel && isEffectFreeNotebookQuery(sql, target.syntax),
            references,
            prerequisites,
        });
        for (const prerequisite of referencedIndices) {
            const list = consumers.get(prerequisite) ?? [];
            list.push(index);
            consumers.set(prerequisite, list);
        }
    });

    const targets = new Set<number>();
    if (request.mode === 'all') {
        for (const index of nodes.keys()) targets.add(index);
    } else if (request.mode === 'above' || request.mode === 'below') {
        // Disabled cells in the range are targets so the summary counts them as skipped.
        const index = snapshot.findIndex((cell) => cell.id === request.cellId);
        if (index >= 0) {
            for (const target of rangeIndices(snapshot, index, request.mode)) targets.add(target);
        }
    } else {
        const index = snapshot.findIndex((cell) => cell.id === request.cellId);
        if (nodes.has(index) && !snapshot[index].isDisabled) {
            targets.add(index);
            if (request.mode === 'affected') {
                // Set iteration also visits newly added consumers, once each.
                for (const target of targets) {
                    for (const consumer of consumers.get(target) ?? []) targets.add(consumer);
                }
            }
        }
    }

    const issues: PlanIssue[] = [];
    const visited = new Set<number>();
    const visiting = new Map<number, number>();
    const stack: Array<{node: PlannedCell; cursor: number; seen: Set<number | string>}> = [];
    const dependencyOrder: number[] = [];
    let skipped = 0;
    let cycleCount = 0;

    function push(node: PlannedCell) {
        visiting.set(node.index, stack.length);
        stack.push({node, cursor: 0, seen: new Set()});
    }

    for (const index of targets) {
        if (snapshot[index].isDisabled) {
            skipped++;
            continue;
        }
        if (visited.has(index)) continue;
        push(nodes.get(index)!);
        while (stack.length) {
            const frame = stack[stack.length - 1];
            const source = frame.node.index;
            const ref = frame.node.paramErrors.length
                ? undefined
                : frame.node.references[frame.cursor++];
            if (!ref) {
                stack.pop();
                visiting.delete(source);
                visited.add(source);
                dependencyOrder.push(source);
                continue;
            }
            const {cellIndex: prerequisite, match, alias} = ref;
            // Checked per reference, before deduplicating by target: `{{cell_1}}`
            // must not let a later `{{source}}` for the same cell through.
            const aliasIssue =
                alias === undefined
                    ? undefined
                    : !(cellTargets[source]?.namedReferences ?? namedReferences)
                      ? 'unsupported'
                      : findCellsByAlias(snapshot, alias).length > 1
                        ? 'duplicate'
                        : undefined;
            if (aliasIssue) {
                if (!frame.seen.has(match)) {
                    frame.seen.add(match);
                    issues.push({kind: aliasIssue, index: source, reference: match});
                }
                continue;
            }
            // An alias no single cell answers to has no index: tell each one apart.
            const key = prerequisite < 0 ? match : prerequisite;
            if (frame.seen.has(key)) continue;
            frame.seen.add(key);
            const target = nodes.get(prerequisite);
            const cycleStart = visiting.get(prerequisite);
            if (prerequisite === source) issues.push({kind: 'self', index: source});
            else if (target?.cell.isDisabled)
                issues.push({kind: 'disabled', index: source, reference: match});
            else if (!target) issues.push({kind: 'missing', index: source, reference: match});
            else if (cycleStart !== undefined) {
                if (cycleCount < MAX_CYCLE_DIAGNOSTICS) {
                    cycleCount++;
                    issues.push({
                        kind: 'cycle',
                        path: [
                            ...stack.slice(cycleStart).map(({node}) => node.index),
                            prerequisite,
                        ],
                    });
                }
            } else if (!visited.has(prerequisite)) push(target);
        }
    }
    if (issues.length > 0) return {kind: 'invalid', issues, targetCount: targets.size};

    const required = new Set<number>();
    for (const index of dependencyOrder) {
        const node = nodes.get(index)!;
        if (
            targets.has(index) ||
            !node.cell.result ||
            node.cell.error ||
            node.paramErrors.length > 0 ||
            !canReuse(node, snapshot) ||
            node.prerequisites.some((prerequisite) => required.has(prerequisite))
        ) {
            required.add(index);
        }
    }

    // A range runs only its own cells. An input outside it must already have a
    // usable output; otherwise name it rather than run more than was asked.
    if (request.mode === 'above' || request.mode === 'below') {
        for (const index of targets) {
            const node = nodes.get(index)!;
            if (node.cell.isDisabled) continue;
            for (const prerequisite of node.prerequisites) {
                if (!targets.has(prerequisite) && required.has(prerequisite)) {
                    issues.push({kind: 'outsideRange', index, prerequisite});
                }
            }
        }
        if (issues.length > 0) return {kind: 'invalid', issues, targetCount: targets.size};
    }

    // Topological order, with the earliest document position winning among ready cells.
    const steps: PlannedCell[] = [];
    const ready: number[] = [];
    const unmet = new Map<number, number>();
    const enqueue = (index: number) => {
        let child = ready.length;
        while (child > 0) {
            const parent = Math.floor((child - 1) / 2);
            if (ready[parent] <= index) break;
            ready[child] = ready[parent];
            child = parent;
        }
        ready[child] = index;
    };
    const takeFirst = () => {
        const index = ready[0];
        const last = ready.pop()!;
        if (ready.length === 0) return index;
        let parent = 0;
        for (;;) {
            let child = 2 * parent + 1;
            if (child >= ready.length) break;
            if (child + 1 < ready.length && ready[child + 1] < ready[child]) child++;
            if (last <= ready[child]) break;
            ready[parent] = ready[child];
            parent = child;
        }
        ready[parent] = last;
        return index;
    };

    for (const index of required) {
        const count = nodes.get(index)!.prerequisites.filter((ref) => required.has(ref)).length;
        unmet.set(index, count);
        if (count === 0) enqueue(index);
    }
    while (ready.length) {
        const index = takeFirst();
        steps.push(nodes.get(index)!);
        for (const consumer of consumers.get(index) ?? []) {
            if (nodes.get(consumer)!.paramErrors.length) continue;
            const count = unmet.get(consumer);
            if (count === undefined) continue;
            unmet.set(consumer, count - 1);
            if (count === 1) enqueue(consumer);
        }
    }
    return {kind: 'ready', plan: {mode: request.mode, cells: snapshot, nodes, steps, skipped}};
}

/** Compare executable inputs, not presentation settings or runtime output. */
export function sameNotebookCellInput(a: NotebookCell, b: NotebookCell): boolean {
    return (
        a.id === b.id &&
        a.type === b.type &&
        a.content === b.content &&
        a.schema === b.schema &&
        a.connectionId === b.connectionId
    );
}
