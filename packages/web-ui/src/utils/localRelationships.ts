import type {ForeignKey, TableSchema} from '@/types/editor';
import type {
    LocalRelationship,
    LocalRelationshipInput,
    LocalRelationshipStatus,
} from '@/types/localRelationships';

export interface LocalRelationshipScope {
    database?: string | null;
    schema?: string | null;
}

export interface NavigableForeignKey extends ForeignKey {
    isLocal?: boolean;
    localRelationshipId?: string;
}

function normalizeLevel(value: string | null | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

export function resolveCanonicalRelationshipScope(params: {
    database?: string | null;
    activeDatabaseName?: string | null;
    schema?: string | null;
    isFlatMultiDb?: boolean;
}): {database?: string; schema?: string} {
    const rawSchema = normalizeLevel(params.schema);
    const database = params.isFlatMultiDb
        ? (rawSchema ??
          normalizeLevel(params.database) ??
          normalizeLevel(params.activeDatabaseName))
        : (normalizeLevel(params.database) ?? normalizeLevel(params.activeDatabaseName));
    const schema = params.isFlatMultiDb ? undefined : rawSchema;
    return {
        ...(database ? {database} : {}),
        ...(schema ? {schema} : {}),
    };
}

export interface ConnectionServerIdentityInput {
    driver?: string | null;
    host?: string | null;
    port?: number | null;
    unix_socket_path?: string | null;
    database?: string | string[] | null;
}

export function connectionServerIdentity(params: ConnectionServerIdentityInput): string {
    const driver = (params.driver ?? '').trim();
    const host = params.host?.trim().toLowerCase() || null;
    const port = params.port ?? null;
    const socket = params.unix_socket_path?.trim() || null;
    let fileTarget: string | null = null;
    if (!host && port === null && !socket) {
        const primary = Array.isArray(params.database)
            ? (params.database[0] ?? '')
            : (params.database ?? '');
        fileTarget = primary.trim() || null;
    }
    return JSON.stringify([driver, host, port, socket, fileTarget]);
}

export function hasConnectionServerIdentityChanged(
    previous: ConnectionServerIdentityInput,
    next: ConnectionServerIdentityInput,
): boolean {
    return connectionServerIdentity(previous) !== connectionServerIdentity(next);
}

export function sameDatabaseScope(
    relDatabase: string | undefined,
    activeDatabase: string | null | undefined,
): boolean {
    return normalizeLevel(relDatabase) === normalizeLevel(activeDatabase);
}

export function filterLocalRelationshipsForDiagram(
    relationships: readonly LocalRelationship[],
    scope: LocalRelationshipScope,
): LocalRelationship[] {
    const activeSchema = normalizeLevel(scope.schema);
    return relationships.filter((rel) => {
        if (!sameDatabaseScope(rel.database, scope.database)) {
            return false;
        }
        if (!activeSchema) {
            return !normalizeLevel(rel.sourceSchema) && !normalizeLevel(rel.targetSchema);
        }
        return (
            normalizeLevel(rel.sourceSchema) === activeSchema ||
            normalizeLevel(rel.targetSchema) === activeSchema
        );
    });
}

export function filterLocalRelationshipsForDiagramRender(
    relationships: readonly LocalRelationship[],
    tables: readonly TableSchema[],
    scope: LocalRelationshipScope,
): LocalRelationship[] {
    const activeSchema = normalizeLevel(scope.schema);
    const tableSet = new Set(tables.map((t) => t.name));
    return relationships.filter((rel) => {
        if (!sameDatabaseScope(rel.database, scope.database)) {
            return false;
        }
        if (
            normalizeLevel(rel.sourceSchema) !== activeSchema ||
            normalizeLevel(rel.targetSchema) !== activeSchema
        ) {
            return false;
        }
        if (!tableSet.has(rel.sourceTable) || !tableSet.has(rel.targetTable)) {
            return false;
        }
        return !getLocalRelationshipStatus(rel, tables, activeSchema).isStale;
    });
}

export function filterLocalRelationshipsForTable(
    relationships: readonly LocalRelationship[],
    tableName: string,
    scope: LocalRelationshipScope,
): LocalRelationship[] {
    const activeSchema = normalizeLevel(scope.schema);
    return relationships.filter((rel) => {
        if (!sameDatabaseScope(rel.database, scope.database)) {
            return false;
        }
        if (rel.sourceTable !== tableName) {
            return false;
        }
        return normalizeLevel(rel.sourceSchema) === activeSchema;
    });
}

export function getLocalRelationshipStatus(
    rel: Pick<
        LocalRelationshipInput,
        | 'sourceSchema'
        | 'sourceTable'
        | 'sourceColumn'
        | 'targetSchema'
        | 'targetTable'
        | 'targetColumn'
    >,
    tables: readonly TableSchema[] | null | undefined,
    activeSchema?: string | null,
): LocalRelationshipStatus {
    if (!tables) {
        return {isStale: false};
    }

    const tablesByName = new Map(tables.map((t) => [t.name, t]));
    const normActiveSchema = normalizeLevel(activeSchema);
    const normSourceSchema = normalizeLevel(rel.sourceSchema);
    const normTargetSchema = normalizeLevel(rel.targetSchema);

    // Only validate against `tables` when the endpoint belongs to the loaded schema.
    if (normSourceSchema === normActiveSchema) {
        const sourceTable = tablesByName.get(rel.sourceTable);
        if (!sourceTable) {
            return {isStale: true, reason: 'missing_source_table'};
        }
        if (!sourceTable.columns.some((col) => col.name === rel.sourceColumn)) {
            return {isStale: true, reason: 'missing_source_column'};
        }
    }

    if (normTargetSchema === normActiveSchema) {
        const targetTable = tablesByName.get(rel.targetTable);
        if (!targetTable) {
            return {isStale: true, reason: 'missing_target_table'};
        }
        if (!targetTable.columns.some((col) => col.name === rel.targetColumn)) {
            return {isStale: true, reason: 'missing_target_column'};
        }
    }

    return {isStale: false};
}

export function isDuplicateLocalRelationship(
    candidate: LocalRelationshipInput,
    existing: readonly LocalRelationship[],
    ignoreId?: string,
): boolean {
    const db = normalizeLevel(candidate.database);
    const sSchema = normalizeLevel(candidate.sourceSchema);
    const tSchema = normalizeLevel(candidate.targetSchema);
    return existing.some(
        (rel) =>
            rel.id !== ignoreId &&
            normalizeLevel(rel.database) === db &&
            normalizeLevel(rel.sourceSchema) === sSchema &&
            rel.sourceTable === candidate.sourceTable.trim() &&
            rel.sourceColumn === candidate.sourceColumn.trim() &&
            normalizeLevel(rel.targetSchema) === tSchema &&
            rel.targetTable === candidate.targetTable.trim() &&
            rel.targetColumn === candidate.targetColumn.trim(),
    );
}

export type LocalRelationshipValidationError =
    | 'missing_source_table'
    | 'missing_source_column'
    | 'missing_target_table'
    | 'missing_target_column'
    | 'identical_endpoints'
    | 'duplicate_relationship'
    | 'stale_source_table'
    | 'stale_source_column'
    | 'stale_target_table'
    | 'stale_target_column';

export function validateLocalRelationshipInput(
    input: LocalRelationshipInput,
    existing: readonly LocalRelationship[],
    options?: {
        ignoreId?: string;
        tables?: readonly TableSchema[] | null;
        activeSchema?: string | null;
    },
): LocalRelationshipValidationError | null {
    const sourceTable = input.sourceTable.trim();
    const sourceColumn = input.sourceColumn.trim();
    const targetTable = input.targetTable.trim();
    const targetColumn = input.targetColumn.trim();

    if (!sourceTable) return 'missing_source_table';
    if (!sourceColumn) return 'missing_source_column';
    if (!targetTable) return 'missing_target_table';
    if (!targetColumn) return 'missing_target_column';

    if (
        normalizeLevel(input.sourceSchema) === normalizeLevel(input.targetSchema) &&
        sourceTable === targetTable &&
        sourceColumn === targetColumn
    ) {
        return 'identical_endpoints';
    }

    if (isDuplicateLocalRelationship(input, existing, options?.ignoreId)) {
        return 'duplicate_relationship';
    }

    const status = getLocalRelationshipStatus(
        {
            ...input,
            sourceTable,
            sourceColumn,
            targetTable,
            targetColumn,
        },
        options?.tables,
        options?.activeSchema,
    );
    if (status.isStale && status.reason) {
        const map = {
            missing_source_table: 'stale_source_table',
            missing_source_column: 'stale_source_column',
            missing_target_table: 'stale_target_table',
            missing_target_column: 'stale_target_column',
        } as const;
        return map[status.reason];
    }

    return null;
}

export function localRelationshipToNavigableForeignKey(
    rel: LocalRelationship,
): NavigableForeignKey {
    return {
        name: rel.name?.trim() || `local_${rel.sourceTable}_${rel.sourceColumn}`,
        column_name: rel.sourceColumn,
        ref_table: rel.targetTable,
        ref_column: rel.targetColumn,
        ref_schema: rel.targetSchema ?? null,
        isLocal: true,
        localRelationshipId: rel.id,
    };
}

/**
 * Merges physical FKs and local relationships for DataGrid navigation only.
 * Physical FKs take precedence when a column has both.
 */
export function buildNavigableForeignKeysForTable(
    physicalFks: readonly ForeignKey[] | undefined | null,
    localRelationships: readonly LocalRelationship[] | undefined | null,
    tableName: string | null | undefined,
    scope: LocalRelationshipScope,
): NavigableForeignKey[] {
    const result: NavigableForeignKey[] = [...(physicalFks ?? [])];
    if (!tableName || !localRelationships || localRelationships.length === 0) {
        return result;
    }

    const scoped = filterLocalRelationshipsForTable(localRelationships, tableName, scope);
    for (const rel of scoped) {
        result.push(localRelationshipToNavigableForeignKey(rel));
    }
    return result;
}
