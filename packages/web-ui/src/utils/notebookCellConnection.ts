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

/**
 * The cells as a reference may read them: a SQL cell whose last run used a
 * connection other than the one it runs on now has no result. A reference to
 * it is then unresolved, and the user must run the cell again first.
 */
export function withoutOutputFromOtherConnections(
    cells: NotebookCell[],
    connectionIdFor: (cell: NotebookCell) => string,
): NotebookCell[] {
    return cells.map((cell) =>
        cell.type === 'sql' && cell.result && ranOnOtherConnection(cell, connectionIdFor(cell))
            ? {...cell, result: null}
            : cell,
    );
}
