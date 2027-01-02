import type {QueryResult} from '@/types/editor';
import type {NotebookCell} from '@/types/notebook';
import type {DriverCapabilities} from '@/types/plugins';
import type {ConnectionData, SavedConnection} from '@/contexts/DatabaseContext';
import {effectiveConnectionCapabilities} from './connectionPolicy';
import {ranOnOtherConnection} from './notebook';
import {usesMultiDatabaseLayout} from './database';
import type {NotebookCellTarget} from './notebookExecutionPlan';
import {
    resolveNotebookSqlSyntax,
    supportsNamedResultReferences,
    variableOptionsForDriver,
    type ResolveVariablesOptions,
} from './notebookVariables';
import type {SqlSyntax} from './sqlSyntax';

/**
 * Why a cell cannot run on its connection: `missing` when the saved connection
 * was deleted, `closed` when it is not open in this window.
 */
export type CellConnectionProblem = 'missing' | 'closed';

/** Everything a notebook needs to plan, prepare and send one cell. */
export interface NotebookConnectionTarget extends NotebookCellTarget {
    driver: string | null;
    capabilities: DriverCapabilities | null;
    syntax: SqlSyntax;
    variableOptions: ResolveVariablesOptions & {dialect: SqlSyntax};
    schemaIsDatabase: boolean;
    selectedDatabases: string[];
    /** Changes when a result of this connection must be serialized differently. */
    dialectFingerprint: string;
    problem?: CellConnectionProblem;
}

/** The connection a cell runs on: its own override, else the notebook connection. */
export function cellConnectionId(
    cell: Pick<NotebookCell, 'type' | 'connectionId'>,
    notebookConnectionId: string,
): string {
    return (cell.type === 'sql' && cell.connectionId) || notebookConnectionId;
}

export function createConnectionTarget({
    connectionId,
    driver,
    capabilities,
    selectedDatabases = [],
    fallbackSchema,
    problem,
}: {
    connectionId: string;
    driver: string | null;
    /** Effective capabilities: the read-only policy already applied. */
    capabilities: DriverCapabilities | null;
    selectedDatabases?: string[];
    fallbackSchema?: string | null;
    problem?: CellConnectionProblem;
}): NotebookConnectionTarget {
    const syntax = resolveNotebookSqlSyntax(capabilities, driver);
    const variableOptions = {
        ...variableOptionsForDriver(capabilities ?? driver, driver),
        dialect: syntax,
    };
    const {identifierQuote, escapeBackslashes, backslashLiterals, booleanLiterals} =
        variableOptions;
    return {
        connectionId,
        driver,
        capabilities,
        syntax,
        variableOptions,
        fallbackSchema: fallbackSchema ?? null,
        schemaIsDatabase: usesMultiDatabaseLayout(capabilities, selectedDatabases),
        selectedDatabases,
        namedReferences: supportsNamedResultReferences(capabilities ?? driver),
        dialectFingerprint: JSON.stringify([
            syntax.dialect,
            syntax.options,
            identifierQuote,
            escapeBackslashes,
            backslashLiterals,
            booleanLiterals,
        ]),
        ...(problem ? {problem} : {}),
    };
}

/**
 * The target of a connection other than the notebook's own, read from the
 * connection's state in this window. A connection that is deleted or not open
 * gets a `problem`: the cell fails before it sends anything, and never falls
 * back to the notebook connection.
 */
export function otherConnectionTarget(
    connectionId: string,
    connections: SavedConnection[],
    data: ConnectionData | undefined,
): NotebookConnectionTarget {
    const saved = connections.find((connection) => connection.id === connectionId);
    if (!saved || !data?.isConnected) {
        return createConnectionTarget({
            connectionId,
            driver: null,
            capabilities: null,
            problem: saved ? 'closed' : 'missing',
        });
    }
    const selectedDatabases = data.selectedDatabases ?? [];
    const capabilities = effectiveConnectionCapabilities(data.capabilities, saved.params.read_only);
    return createConnectionTarget({
        connectionId,
        driver: data.driver,
        capabilities,
        selectedDatabases,
        fallbackSchema:
            data.activeSchema ||
            (usesMultiDatabaseLayout(capabilities, selectedDatabases)
                ? selectedDatabases[0]
                : null),
    });
}

// Settings that do not change which data a connection reads.
const POLICY_PARAMS: ReadonlySet<string> = new Set([
    'read_only',
    'transaction_mode',
    'mcp_approval_mode',
    'mcp_skip_read_only_transaction',
    'save_in_keychain',
    'password',
    'has_inline_password',
]);

/**
 * The settings of a saved connection that decide which data it reads, such as
 * host and database. A connection keeps its id when these change.
 */
export function connectionSettings(params: SavedConnection['params'] | undefined): string {
    return JSON.stringify(
        Object.entries(params ?? {})
            .filter(([name, value]) => value !== undefined && !POLICY_PARAMS.has(name))
            .sort(([a], [b]) => (a < b ? -1 : 1)),
    );
}

/** What a result was built from: its connection and the results it read. */
export interface ResultOrigin {
    connectionId: string;
    /** `connectionSettings` of that connection when the result was read. */
    settings?: string;
    prerequisites: ReadonlyArray<{
        id: string;
        result?: QueryResult | null;
        /** Where the input came from, for a restored result that has no origin. */
        connectionId?: string;
    }>;
}

/**
 * Whether `result`, or a result it was built from at any level, was read before
 * the settings of its connection changed. A result without an origin is unknown
 * and does not count.
 */
export function wasReadWithOldSettings(
    result: QueryResult,
    originOf: (result: QueryResult) => ResultOrigin | undefined,
    settingsOf: (connectionId: string) => string,
): boolean {
    const pending = [result];
    const seen = new Set<QueryResult>();
    while (pending.length) {
        const current = pending.pop()!;
        if (seen.has(current)) continue;
        seen.add(current);
        const origin = originOf(current);
        if (!origin) continue;
        if (origin.settings !== undefined && origin.settings !== settingsOf(origin.connectionId))
            return true;
        for (const input of origin.prerequisites) if (input.result) pending.push(input.result);
    }
    return false;
}

/**
 * The cells as a reference may read them: a SQL cell whose output came from a
 * connection other than the one it runs on now has no result. The same applies
 * to an output built from such a result, at any level, and to rows read before
 * the settings of their connection changed. A reference to it is then
 * unresolved, and the user must run the cell again first.
 */
export function withoutOutputFromOtherConnections(
    cells: NotebookCell[],
    connectionIdFor: (cell: NotebookCell) => string,
    originOf: (result: QueryResult) => ResultOrigin | undefined = () => undefined,
    settingsOf?: (connectionId: string) => string,
): NotebookCell[] {
    const byId = new Map(cells.map((cell) => [cell.id, cell]));
    // Results that no other connection contributed to.
    const clean = new Set<QueryResult>();
    const builtElsewhere = (start: NotebookCell, result: QueryResult): boolean => {
        const pending: Array<{result: QueryResult; runsOn: string; recorded?: string}> = [
            {result, runsOn: connectionIdFor(start)},
        ];
        const seen = new Set<QueryResult>();
        while (pending.length) {
            const {result: current, runsOn, recorded} = pending.pop()!;
            const origin = originOf(current);
            const ranOn = origin?.connectionId ?? recorded;
            if (ranOn && ranOn !== runsOn) return true;
            if (clean.has(current) || seen.has(current)) continue;
            seen.add(current);
            if (!origin) continue;
            if (
                settingsOf &&
                origin.settings !== undefined &&
                origin.settings !== settingsOf(origin.connectionId)
            )
                return true;
            for (const input of origin.prerequisites) {
                if (!input.result) continue;
                const source = byId.get(input.id);
                pending.push({
                    result: input.result,
                    // A deleted cell runs nowhere now. Its rows count only when
                    // they came from the connection of the cell that read them.
                    runsOn: source ? connectionIdFor(source) : origin.connectionId,
                    recorded: input.connectionId,
                });
            }
        }
        for (const checked of seen) clean.add(checked);
        return false;
    };
    return cells.map((cell) =>
        cell.type === 'sql' &&
        cell.result &&
        (ranOnOtherConnection(cell, connectionIdFor(cell)) || builtElsewhere(cell, cell.result))
            ? {...cell, result: null}
            : cell,
    );
}
