import {describe, it, expect} from 'vitest';
import {GOOGLESQL_CAPS} from '../../../../tests/fixtures/sql-syntax/googlesql';
import type {ForeignKey} from '@/types/schema';
import type {DriverCapabilities, PluginManifest} from '@/types/plugins';
import {
    pickPrimaryForeignKeyByColumn,
    isForeignKeyValueNavigable,
    isNumericColumnType,
    buildForeignKeyFilterClause,
    getForeignKeyForPreview,
    getReferencedSchema,
    isCrossSchemaForeignKey,
    formatForeignKeyReference,
} from '@/utils/foreignKeys';

const fk = (
    name: string,
    column_name: string,
    ref_table: string,
    ref_column: string,
): ForeignKey => ({name, column_name, ref_table, ref_column});

describe('foreignKeys', () => {
    describe('pickPrimaryForeignKeyByColumn', () => {
        it('returns an empty map for undefined/null/empty input', () => {
            expect(pickPrimaryForeignKeyByColumn(undefined).size).toBe(0);
            expect(pickPrimaryForeignKeyByColumn(null).size).toBe(0);
            expect(pickPrimaryForeignKeyByColumn([]).size).toBe(0);
        });

        it('indexes single-column FKs by their source column', () => {
            const fks = [
                fk('fk_org', 'org_id', 'organizations', 'id'),
                fk('fk_role', 'role_id', 'roles', 'id'),
            ];
            const map = pickPrimaryForeignKeyByColumn(fks);
            expect(map.size).toBe(2);
            expect(map.get('org_id')?.ref_table).toBe('organizations');
            expect(map.get('role_id')?.ref_table).toBe('roles');
        });

        it('skips composite FKs (entries that share a constraint name)', () => {
            const fks = [
                fk('fk_composite', 'tenant_id', 'memberships', 'tenant_id'),
                fk('fk_composite', 'user_id', 'memberships', 'user_id'),
                fk('fk_country', 'country_code', 'countries', 'code'),
            ];
            const map = pickPrimaryForeignKeyByColumn(fks);
            expect(map.size).toBe(1);
            expect(map.has('tenant_id')).toBe(false);
            expect(map.has('user_id')).toBe(false);
            expect(map.get('country_code')?.ref_table).toBe('countries');
        });

        it('keeps the first occurrence when multiple single-column FKs hit the same column', () => {
            const fks = [
                fk('fk_first', 'owner_id', 'users', 'id'),
                fk('fk_second', 'owner_id', 'service_accounts', 'id'),
            ];
            const map = pickPrimaryForeignKeyByColumn(fks);
            expect(map.size).toBe(1);
            expect(map.get('owner_id')?.name).toBe('fk_first');
        });
    });

    describe('isForeignKeyValueNavigable', () => {
        it('rejects null, undefined, and empty string', () => {
            expect(isForeignKeyValueNavigable(null)).toBe(false);
            expect(isForeignKeyValueNavigable(undefined)).toBe(false);
            expect(isForeignKeyValueNavigable('')).toBe(false);
        });

        it('accepts numbers, non-empty strings, and zero', () => {
            expect(isForeignKeyValueNavigable(0)).toBe(true);
            expect(isForeignKeyValueNavigable(42)).toBe(true);
            expect(isForeignKeyValueNavigable('abc')).toBe(true);
            expect(isForeignKeyValueNavigable(false)).toBe(true);
        });
    });

    describe('getReferencedSchema', () => {
        const crossSchema = {...fk('fk_org', 'org_id', 'organizations', 'id'), ref_schema: 'core'};

        it('prefers the referenced schema over the source schema', () => {
            expect(getReferencedSchema(crossSchema, 'billing')).toBe('core');
        });

        it('falls back to the source schema when the driver reports none', () => {
            const plain = fk('fk_org', 'org_id', 'organizations', 'id');
            expect(getReferencedSchema(plain, 'billing')).toBe('billing');
            expect(getReferencedSchema({...plain, ref_schema: null}, 'billing')).toBe('billing');
            expect(getReferencedSchema({...plain, ref_schema: ''}, 'billing')).toBe('billing');
        });

        it('returns undefined when neither schema is known', () => {
            expect(getReferencedSchema(fk('fk', 'a', 'b', 'c'), null)).toBeUndefined();
            expect(getReferencedSchema(fk('fk', 'a', 'b', 'c'), '')).toBeUndefined();
        });
    });

    describe('isCrossSchemaForeignKey', () => {
        const plain = fk('fk_org', 'org_id', 'organizations', 'id');

        it('is true when the referenced schema differs from the source schema', () => {
            expect(isCrossSchemaForeignKey({...plain, ref_schema: 'core'}, 'billing')).toBe(true);
            expect(isCrossSchemaForeignKey({...plain, ref_schema: 'core'})).toBe(true);
        });

        it('is false within one schema or when the driver reports none', () => {
            expect(isCrossSchemaForeignKey({...plain, ref_schema: 'core'}, 'core')).toBe(false);
            expect(isCrossSchemaForeignKey(plain, 'billing')).toBe(false);
            expect(isCrossSchemaForeignKey({...plain, ref_schema: null}, 'billing')).toBe(false);
            expect(isCrossSchemaForeignKey({...plain, ref_schema: ''})).toBe(false);
        });
    });

    describe('isNumericColumnType', () => {
        it('recognises common numeric types across drivers', () => {
            for (const t of [
                'INT',
                'int(11)',
                'bigint unsigned',
                'DECIMAL(10,2)',
                'numeric',
                'double precision',
                'real',
                'float',
                'serial',
                'bigserial',
                'money',
            ]) {
                expect(isNumericColumnType(t)).toBe(true);
            }
        });

        it('returns false for non-numeric or missing types', () => {
            expect(isNumericColumnType(undefined)).toBe(false);
            expect(isNumericColumnType('')).toBe(false);
            expect(isNumericColumnType('varchar(255)')).toBe(false);
            expect(isNumericColumnType('text')).toBe(false);
            expect(isNumericColumnType('uuid')).toBe(false);
            expect(isNumericColumnType('timestamp')).toBe(false);
        });
    });

    describe('buildForeignKeyFilterClause', () => {
        const orgFk = fk('fk_org', 'org_id', 'organizations', 'id');

        it('emits numbers unquoted and quotes the identifier per driver', () => {
            expect(buildForeignKeyFilterClause(orgFk, 42, 'mysql')).toBe('`id` = 42');
            expect(buildForeignKeyFilterClause(orgFk, 42, 'postgres')).toBe('"id" = 42');
            expect(buildForeignKeyFilterClause(orgFk, 42, 'sqlite')).toBe('"id" = 42');
        });

        it('backslash-escapes string values for a GoogleSQL plugin', () => {
            const bq = GOOGLESQL_CAPS;
            expect(buildForeignKeyFilterClause(orgFk, "O'Brien\\", bq)).toBe(
                "`id` = 'O\\'Brien\\\\'",
            );
            expect(buildForeignKeyFilterClause(orgFk, "O'Brien", 'postgres')).toBe(
                `"id" = 'O''Brien'`,
            );
        });

        it('uses mode-independent MySQL literals for strings with backslashes', () => {
            expect(buildForeignKeyFilterClause(orgFk, "C:\\temp\\O'B", 'mysql')).toBe(
                "`id` = _utf8mb4 X'433a5c74656d705c4f2742'",
            );
            expect(buildForeignKeyFilterClause(orgFk, 'café\\', 'mysql')).toBe(
                "`id` = _utf8mb4 X'636166c3a95c'",
            );
            expect(buildForeignKeyFilterClause(orgFk, 'a\0b', 'mysql')).toBe(
                "`id` = _utf8mb4 X'610062'",
            );
            expect(buildForeignKeyFilterClause(orgFk, 'C:\\temp\\', 'postgres')).toBe(
                `"id" = 'C:\\temp\\'`,
            );
            expect(buildForeignKeyFilterClause(orgFk, 'C:\\temp\\', 'sqlite')).toBe(
                `"id" = 'C:\\temp\\'`,
            );
        });

        it('uses mode-independent literals for a plugin inheriting MySQL syntax', () => {
            const caps: DriverCapabilities = {
                ...GOOGLESQL_CAPS,
                sql_dialect: 'generic',
                sql_syntax: {extends: 'mysql'},
            };

            expect(buildForeignKeyFilterClause(orgFk, 'a\\b', caps)).toBe(
                "`id` = _utf8mb4 X'615c62'",
            );
        });

        it('writes booleans in the declared boolean_literals style', () => {
            const numeric = {
                ...GOOGLESQL_CAPS,
                sql_syntax: {...GOOGLESQL_CAPS.sql_syntax, boolean_literals: 'numeric' as const},
            };
            expect(buildForeignKeyFilterClause(orgFk, true, GOOGLESQL_CAPS)).toBe('`id` = TRUE');
            expect(buildForeignKeyFilterClause(orgFk, false, numeric)).toBe('`id` = 0');
            expect(buildForeignKeyFilterClause(orgFk, true, 'mysql')).toBe('`id` = TRUE');
            expect(buildForeignKeyFilterClause(orgFk, false, 'postgres')).toBe('"id" = FALSE');
        });

        it('treats bigint values as numeric', () => {
            expect(buildForeignKeyFilterClause(orgFk, BigInt('9007199254740993'), 'postgres')).toBe(
                '"id" = 9007199254740993',
            );
        });

        it('compares MySQL FLOAT values using their widened single precision', () => {
            const capabilities: DriverCapabilities = {
                schemas: true,
                views: true,
                routines: true,
                file_based: false,
                folder_based: false,
                identifier_quote: '`',
                alter_primary_key: true,
                sql_dialect: 'mysql',
            };
            const manifest: PluginManifest = {
                id: 'mysql-compatible',
                name: 'MySQL compatible',
                version: '1.0.0',
                description: '',
                default_port: 3306,
                capabilities,
            };
            for (const driver of ['mysql', capabilities, manifest]) {
                for (const columnType of ['float', 'FLOAT UNSIGNED']) {
                    expect(buildForeignKeyFilterClause(orgFk, 89.9, driver, columnType)).toBe(
                        '`id` = 89.9000015258789',
                    );
                }
                expect(buildForeignKeyFilterClause(orgFk, 1e100, driver, 'float')).toBe(
                    '`id` = 1e+100',
                );
                expect(buildForeignKeyFilterClause(orgFk, 89.9, driver, 'double')).toBe(
                    '`id` = 89.9',
                );
            }
            expect(buildForeignKeyFilterClause(orgFk, 89.9, 'postgres', 'float')).toBe(
                '"id" = 89.9',
            );
        });

        it('compares PostgreSQL real values at column precision', () => {
            const capabilities: DriverCapabilities = {
                schemas: true,
                views: true,
                routines: true,
                file_based: false,
                folder_based: false,
                identifier_quote: '"',
                alter_primary_key: true,
                sql_dialect: 'postgres',
            };
            for (const driver of ['postgres', 'postgresql', capabilities]) {
                for (const columnType of ['real', 'FLOAT4']) {
                    expect(buildForeignKeyFilterClause(orgFk, 89.9, driver, columnType)).toBe(
                        '"id" = CAST(89.9 AS real)',
                    );
                }
            }
            expect(buildForeignKeyFilterClause(orgFk, 89.9, 'postgres', 'double precision')).toBe(
                '"id" = 89.9',
            );
            expect(buildForeignKeyFilterClause(orgFk, 89.9, 'mysql', 'real')).toBe('`id` = 89.9');
        });

        it('quotes identically for a postgres-dialect plugin manifest as for the bare "postgres" string (issue #614)', () => {
            const pluginManifest: PluginManifest = {
                id: 'postgresql',
                name: 'PostgreSQL',
                version: '1.0.0',
                description: '',
                default_port: 5432,
                capabilities: {
                    schemas: true,
                    views: true,
                    routines: true,
                    file_based: false,
                    folder_based: false,
                    identifier_quote: '"',
                    alter_primary_key: true,
                    sql_dialect: 'postgres',
                },
            };
            expect(buildForeignKeyFilterClause(orgFk, 42, pluginManifest)).toBe(
                buildForeignKeyFilterClause(orgFk, 42, 'postgres'),
            );
        });

        it('quotes string values and escapes embedded single quotes', () => {
            const slugFk = fk('fk_slug', 'slug', 'pages', 'slug');
            expect(buildForeignKeyFilterClause(slugFk, "o'brien", 'postgres')).toBe(
                `"slug" = 'o''brien'`,
            );
        });

        it('emits numeric strings unquoted when the source column is numeric', () => {
            expect(buildForeignKeyFilterClause(orgFk, '42', 'postgres', 'BIGINT')).toBe(
                '"id" = 42',
            );
        });

        it('keeps numeric strings quoted when the source column type is unknown', () => {
            expect(buildForeignKeyFilterClause(orgFk, '42', 'postgres')).toBe(`"id" = '42'`);
        });

        it('emits booleans as TRUE/FALSE', () => {
            const flagFk = fk('fk_flag', 'active', 'settings', 'active');
            expect(buildForeignKeyFilterClause(flagFk, true, 'postgres')).toBe('"active" = TRUE');
            expect(buildForeignKeyFilterClause(flagFk, false, 'postgres')).toBe('"active" = FALSE');
        });

        it('escapes identifiers that contain the quote character', () => {
            const weirdFk = fk('fk_weird', '"id', 'weird', '"id');
            expect(buildForeignKeyFilterClause(weirdFk, 1, 'postgres')).toBe(`"""id" = 1`);
        });
    });

    describe('getForeignKeyForPreview', () => {
        const orgFk = fk('fk_org', 'org_id', 'organizations', 'id');
        const fksByColumn = pickPrimaryForeignKeyByColumn([
            orgFk,
            fk('fk_role', 'role_id', 'roles', 'id'),
        ]);

        it('returns the FK for a navigable value on an FK column', () => {
            expect(getForeignKeyForPreview('org_id', 42, fksByColumn)).toEqual(orgFk);
            expect(getForeignKeyForPreview('org_id', 'abc', fksByColumn)).toEqual(orgFk);
        });

        it('returns null for a non-FK column', () => {
            expect(getForeignKeyForPreview('name', 42, fksByColumn)).toBeNull();
        });

        it('returns null for null, undefined, and empty string values', () => {
            expect(getForeignKeyForPreview('org_id', null, fksByColumn)).toBeNull();
            expect(getForeignKeyForPreview('org_id', undefined, fksByColumn)).toBeNull();
            expect(getForeignKeyForPreview('org_id', '', fksByColumn)).toBeNull();
        });

        it('returns null when the row is pending delete or an insertion', () => {
            expect(
                getForeignKeyForPreview('org_id', 42, fksByColumn, {
                    isPendingDelete: true,
                }),
            ).toBeNull();
            expect(
                getForeignKeyForPreview('org_id', 42, fksByColumn, {
                    isInsertion: true,
                }),
            ).toBeNull();
        });

        it('returns null for composite FK columns not in the map', () => {
            const compositeMap = pickPrimaryForeignKeyByColumn([
                fk('fk_composite', 'tenant_id', 'memberships', 'tenant_id'),
                fk('fk_composite', 'user_id', 'memberships', 'user_id'),
            ]);
            expect(getForeignKeyForPreview('tenant_id', 1, compositeMap)).toBeNull();
        });
    });
});

describe('formatForeignKeyReference', () => {
    it('names the referenced column and the constraint', () => {
        expect(formatForeignKeyReference(fk('fk_user', 'user_id', 'users', 'id'))).toBe(
            'users.id (fk_user)',
        );
    });

    it('includes the schema when the driver reports one', () => {
        expect(
            formatForeignKeyReference({
                ...fk('fk_user', 'user_id', 'users', 'id'),
                ref_schema: 'auth',
            }),
        ).toBe('auth.users.id (fk_user)');
    });

    it('omits generated SQLite constraint names', () => {
        expect(
            formatForeignKeyReference(fk('fk_0_users', 'user_id', 'users', 'id'), 'sqlite'),
        ).toBe('users.id');
    });

    it('keeps names of the same shape on other drivers', () => {
        expect(
            formatForeignKeyReference(fk('fk_0_users', 'user_id', 'users', 'id'), 'postgres'),
        ).toBe('users.id (fk_0_users)');
        expect(formatForeignKeyReference(fk('fk_0_users', 'user_id', 'users', 'id'))).toBe(
            'users.id (fk_0_users)',
        );
    });

    it('omits the constraint name when it is empty', () => {
        expect(formatForeignKeyReference(fk('', 'user_id', 'users', 'id'))).toBe('users.id');
    });
});
