import {describe, expect, it} from 'vitest';
import type {ForeignKey, TableSchema} from '@/types/editor';
import type {LocalRelationship} from '@/types/localRelationships';
import {
    buildNavigableForeignKeysForTable,
    connectionServerIdentity,
    filterLocalRelationshipsForDiagram,
    filterLocalRelationshipsForDiagramRender,
    filterLocalRelationshipsForTable,
    getLocalRelationshipStatus,
    hasConnectionServerIdentityChanged,
    localRelationshipToNavigableForeignKey,
    resolveCanonicalRelationshipScope,
    sameDatabaseScope,
    validateLocalRelationshipInput,
} from '@/utils/localRelationships';
import {
    buildForeignKeyFilterClause,
    getForeignKeyForPreview,
    pickPrimaryForeignKeyByColumn,
} from '@/utils/foreignKeys';

const makeTable = (
    name: string,
    columns: string[],
    foreign_keys: ForeignKey[] = [],
): TableSchema => ({
    name,
    columns: columns.map((col, idx) => ({
        name: col,
        data_type: idx === 0 ? 'integer' : 'varchar',
        is_pk: idx === 0,
        is_nullable: false,
        is_auto_increment: idx === 0,
    })),
    foreign_keys,
});

const TABLES: TableSchema[] = [
    makeTable('orders', ['id', 'customer_code', 'total']),
    makeTable('customers', ['id', 'code', 'name']),
];

const REL: LocalRelationship = {
    id: 'rel-1',
    database: 'shop',
    sourceSchema: 'public',
    sourceTable: 'orders',
    sourceColumn: 'customer_code',
    targetSchema: 'public',
    targetTable: 'customers',
    targetColumn: 'code',
    name: 'orders_customer_code_fk',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
};

describe('localRelationships', () => {
    describe('sameDatabaseScope & filtering', () => {
        it('isolates relationships by database and schema', () => {
            const otherDb: LocalRelationship = {...REL, id: 'rel-2', database: 'analytics'};
            const otherSchema: LocalRelationship = {
                ...REL,
                id: 'rel-3',
                sourceSchema: 'billing',
                targetSchema: 'billing',
            };
            const list = [REL, otherDb, otherSchema];

            expect(sameDatabaseScope('shop', 'shop')).toBe(true);
            expect(sameDatabaseScope('shop', 'analytics')).toBe(false);
            expect(sameDatabaseScope(undefined, null)).toBe(true);

            expect(
                filterLocalRelationshipsForDiagram(list, {database: 'shop', schema: 'public'}).map(
                    (r) => r.id,
                ),
            ).toEqual(['rel-1']);

            expect(
                filterLocalRelationshipsForTable(list, 'orders', {
                    database: 'shop',
                    schema: 'public',
                }).map((r) => r.id),
            ).toEqual(['rel-1']);

            expect(
                filterLocalRelationshipsForTable(list, 'orders', {
                    database: 'shop',
                    schema: 'billing',
                }).map((r) => r.id),
            ).toEqual(['rel-3']);
        });

        it('does not treat a missing database as a wildcard', () => {
            const unscoped: LocalRelationship = {...REL, id: 'rel-unscoped', database: undefined};
            expect(sameDatabaseScope(undefined, 'shop')).toBe(false);
            expect(
                filterLocalRelationshipsForDiagram([unscoped, REL], {
                    database: 'shop',
                    schema: 'public',
                }).map((r) => r.id),
            ).toEqual(['rel-1']);
        });

        it('resolves canonical relationship scope consistently across driver layouts', () => {
            // Single-db Postgres
            expect(
                resolveCanonicalRelationshipScope({
                    database: undefined,
                    activeDatabaseName: 'app_db',
                    schema: 'public',
                    isFlatMultiDb: false,
                }),
            ).toEqual({database: 'app_db', schema: 'public'});

            // SQLite: file path is database, never schema
            expect(
                resolveCanonicalRelationshipScope({
                    database: undefined,
                    activeDatabaseName: '/tmp/app.db',
                    schema: undefined,
                    isFlatMultiDb: false,
                }),
            ).toEqual({database: '/tmp/app.db'});

            // Single-db MySQL: no schema
            expect(
                resolveCanonicalRelationshipScope({
                    database: undefined,
                    activeDatabaseName: 'shop',
                    schema: undefined,
                    isFlatMultiDb: false,
                }),
            ).toEqual({database: 'shop'});

            // Cross-db MySQL (flat multi-db): uses selected db as database, no schema
            expect(
                resolveCanonicalRelationshipScope({
                    database: undefined,
                    activeDatabaseName: 'shop',
                    schema: 'billing',
                    isFlatMultiDb: true,
                }),
            ).toEqual({database: 'billing'});
        });

        it('does not render out-of-schema endpoints against same-named tables in active schema', () => {
            const crossSchemaToSameNamed: LocalRelationship = {
                ...REL,
                id: 'rel-cross',
                sourceSchema: 'public',
                sourceTable: 'orders',
                sourceColumn: 'customer_code',
                targetSchema: 'archive',
                targetTable: 'customers',
                targetColumn: 'code',
            };
            const sameSchema: LocalRelationship = {
                ...REL,
                id: 'rel-same',
            };

            const rendered = filterLocalRelationshipsForDiagramRender(
                [crossSchemaToSameNamed, sameSchema],
                TABLES,
                {database: 'shop', schema: 'public'},
            );
            expect(rendered.map((r) => r.id)).toEqual(['rel-same']);
        });

        it('detects server identity changes while preserving unrelated edits', () => {
            const base = {
                driver: 'postgres',
                host: 'prod-db.internal',
                port: 5432,
                database: 'app',
            };
            // Display name / credentials / multi-db selection do not change server identity
            expect(
                hasConnectionServerIdentityChanged(base, {
                    ...base,
                    host: 'PROD-DB.INTERNAL',
                    database: ['app', 'analytics'],
                }),
            ).toBe(false);

            // Changing host, port, or driver changes server identity
            expect(
                hasConnectionServerIdentityChanged(base, {
                    ...base,
                    host: 'staging-db.internal',
                }),
            ).toBe(true);
            expect(
                hasConnectionServerIdentityChanged(base, {
                    ...base,
                    port: 5433,
                }),
            ).toBe(true);
            expect(
                hasConnectionServerIdentityChanged(base, {
                    ...base,
                    driver: 'mysql',
                }),
            ).toBe(true);

            // File-backed driver (SQLite): changing file path changes identity
            expect(
                hasConnectionServerIdentityChanged(
                    {driver: 'sqlite', database: '/data/a.db'},
                    {driver: 'sqlite', database: '/data/b.db'},
                ),
            ).toBe(true);
            expect(connectionServerIdentity(base)).not.toBe(
                connectionServerIdentity({...base, host: 'other'}),
            );
        });
    });

    describe('getLocalRelationshipStatus', () => {
        it('returns valid when source and target tables/columns exist', () => {
            expect(getLocalRelationshipStatus(REL, TABLES, 'public')).toEqual({isStale: false});
        });

        it('returns unknown/non-stale when schema metadata is not loaded', () => {
            expect(getLocalRelationshipStatus(REL, null, 'public')).toEqual({isStale: false});
        });

        it('detects missing source table, source column, target table, and target column', () => {
            expect(
                getLocalRelationshipStatus({...REL, sourceTable: 'gone'}, TABLES, 'public'),
            ).toEqual({isStale: true, reason: 'missing_source_table'});

            expect(
                getLocalRelationshipStatus({...REL, sourceColumn: 'gone_col'}, TABLES, 'public'),
            ).toEqual({isStale: true, reason: 'missing_source_column'});

            expect(
                getLocalRelationshipStatus({...REL, targetTable: 'gone'}, TABLES, 'public'),
            ).toEqual({isStale: true, reason: 'missing_target_table'});

            expect(
                getLocalRelationshipStatus({...REL, targetColumn: 'gone_col'}, TABLES, 'public'),
            ).toEqual({isStale: true, reason: 'missing_target_column'});
        });
    });

    describe('validateLocalRelationshipInput', () => {
        it('rejects identical source and target column', () => {
            expect(
                validateLocalRelationshipInput(
                    {
                        database: 'shop',
                        sourceSchema: 'public',
                        sourceTable: 'orders',
                        sourceColumn: 'id',
                        targetSchema: 'public',
                        targetTable: 'orders',
                        targetColumn: 'id',
                    },
                    [],
                    {tables: TABLES, activeSchema: 'public'},
                ),
            ).toBe('identical_endpoints');
        });

        it('rejects duplicate relationships except when editing the same id', () => {
            const input = {
                database: 'shop',
                sourceSchema: 'public',
                sourceTable: 'orders',
                sourceColumn: 'customer_code',
                targetSchema: 'public',
                targetTable: 'customers',
                targetColumn: 'code',
            };
            expect(
                validateLocalRelationshipInput(input, [REL], {
                    tables: TABLES,
                    activeSchema: 'public',
                }),
            ).toBe('duplicate_relationship');
            expect(
                validateLocalRelationshipInput(input, [REL], {
                    ignoreId: 'rel-1',
                    tables: TABLES,
                    activeSchema: 'public',
                }),
            ).toBeNull();
        });

        it('rejects stale column selections', () => {
            expect(
                validateLocalRelationshipInput(
                    {
                        database: 'shop',
                        sourceSchema: 'public',
                        sourceTable: 'orders',
                        sourceColumn: 'missing_col',
                        targetSchema: 'public',
                        targetTable: 'customers',
                        targetColumn: 'code',
                    },
                    [],
                    {tables: TABLES, activeSchema: 'public'},
                ),
            ).toBe('stale_source_column');
        });
    });

    describe('navigation integration helpers', () => {
        it('preserves physical FKs and appends local relationships without mutating physical FKs', () => {
            const physical: ForeignKey[] = [
                {
                    name: 'fk_orders_user',
                    column_name: 'user_id',
                    ref_table: 'users',
                    ref_column: 'id',
                },
            ];
            const merged = buildNavigableForeignKeysForTable(physical, [REL], 'orders', {
                database: 'shop',
                schema: 'public',
            });
            expect(physical).toHaveLength(1);
            expect(merged).toHaveLength(2);
            expect(merged[0].name).toBe('fk_orders_user');
            expect(merged[1].isLocal).toBe(true);
            expect(merged[1].ref_table).toBe('customers');

            const map = pickPrimaryForeignKeyByColumn(merged);
            expect(map.get('user_id')?.name).toBe('fk_orders_user');
            expect(map.get('customer_code')?.ref_table).toBe('customers');

            // NULL keys are never navigable
            expect(getForeignKeyForPreview('customer_code', null, map)).toBeNull();
            expect(getForeignKeyForPreview('customer_code', 'C-42', map)?.ref_table).toBe(
                'customers',
            );

            // Filter clause quotes string values properly
            expect(
                buildForeignKeyFilterClause(
                    localRelationshipToNavigableForeignKey(REL),
                    'C-42',
                    'postgres',
                    'varchar',
                ),
            ).toBe('"code" = \'C-42\'');
        });

        it('gives physical FKs precedence when a column has both physical and local relationships', () => {
            const physical: ForeignKey[] = [
                {
                    name: 'fk_physical',
                    column_name: 'customer_code',
                    ref_table: 'physical_customers',
                    ref_column: 'code',
                },
            ];
            const merged = buildNavigableForeignKeysForTable(physical, [REL], 'orders', {
                database: 'shop',
                schema: 'public',
            });
            const map = pickPrimaryForeignKeyByColumn(merged);
            expect(map.get('customer_code')?.ref_table).toBe('physical_customers');
            expect(map.get('customer_code')?.isLocal).toBeUndefined();
        });
    });
});
