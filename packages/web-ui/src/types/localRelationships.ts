export interface LocalRelationshipInput {
    database?: string;
    sourceSchema?: string;
    sourceTable: string;
    sourceColumn: string;
    targetSchema?: string;
    targetTable: string;
    targetColumn: string;
    name?: string;
}

export interface LocalRelationship extends LocalRelationshipInput {
    id: string;
    createdAt: string;
    updatedAt: string;
}

export interface LocalRelationshipsState {
    relationships: LocalRelationship[];
}

export type LocalRelationshipStaleReason =
    | 'missing_source_table'
    | 'missing_source_column'
    | 'missing_target_table'
    | 'missing_target_column';

export interface LocalRelationshipStatus {
    isStale: boolean;
    reason?: LocalRelationshipStaleReason;
}
