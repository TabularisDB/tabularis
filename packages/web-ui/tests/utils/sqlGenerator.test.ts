import {describe, it, expect} from 'vitest';
import {
    getIdentifierQuote,
    generateColumnDefinition,
    generatePrimaryKeyConstraint,
    generateForeignKeyConstraints,
    generateIndexStatements,
    generateCreateTableSQL,
    generateTableQuerySQL,
    type TableColumn,
    type ForeignKey,
    type Index,
    type DatabaseDriver,
} from '@/utils/sqlGenerator';
import {extractQueryParams} from '@/utils/queryParameters';
import type {DriverCapabilities} from '@/types/plugins';

const makeCaps = (overrides: Partial<DriverCapabilities> = {}): DriverCapabilities => ({
    schemas: false,
    views: false,
    routines: false,
    file_based: false,
    folder_based: false,
    identifier_quote: '"',
    alter_primary_key: false,
    auto_increment_keyword: '',
    serial_type: '',
    inline_pk: false,
    ...overrides,
});

describe('sqlGenerator utils', () => {
    describe('getIdentifierQuote', () => {
        it('should return backtick for MySQL', () => {
            expect(getIdentifierQuote('mysql')).toBe('`');
        });

        it('should return backtick for MariaDB', () => {
            expect(getIdentifierQuote('mariadb')).toBe('`');
        });

        it('should return double quote for PostgreSQL', () => {
            expect(getIdentifierQuote('postgresql')).toBe('"');
        });

        it('should return double quote for SQLite', () => {
            expect(getIdentifierQuote('sqlite')).toBe('"');
        });
    });

    describe('generateColumnDefinition', () => {
        const baseColumn: TableColumn = {
            name: 'id',
            data_type: 'INT',
            is_pk: true,
            is_nullable: false,
            is_auto_increment: false,
            default_value: null,
        };

        it('should generate basic column definition', () => {
            const result = generateColumnDefinition(baseColumn, 'mysql');
            expect(result).toBe('  `id` INT NOT NULL');
        });

        it('should handle nullable columns', () => {
            const column = {...baseColumn, is_nullable: true};
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe('  `id` INT');
            expect(result).not.toContain('NOT NULL');
        });

        it('should add DEFAULT clause', () => {
            const column = {...baseColumn, default_value: '0'};
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe('  `id` INT NOT NULL DEFAULT 0');
        });

        it('should handle string default values', () => {
            const column = {...baseColumn, default_value: "'active'"};
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe("  `id` INT NOT NULL DEFAULT 'active'");
        });

        it('should restate the default as SQL when the driver reports it raw (MySQL)', () => {
            const quoted = {...baseColumn, default_value: "it's", default_sql: "'it''s'"};
            expect(generateColumnDefinition(quoted, 'mysql')).toBe(
                "  `id` INT NOT NULL DEFAULT 'it''s'",
            );
            const expression = {
                ...baseColumn,
                default_value: 'CURRENT_TIMESTAMP',
                default_sql: 'CURRENT_TIMESTAMP',
            };
            expect(generateColumnDefinition(expression, 'mysql')).toBe(
                '  `id` INT NOT NULL DEFAULT CURRENT_TIMESTAMP',
            );
        });

        it('should add AUTO_INCREMENT for MySQL', () => {
            const column = {...baseColumn, is_auto_increment: true};
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe('  `id` INT NOT NULL AUTO_INCREMENT');
        });

        it('should add AUTO_INCREMENT for MariaDB', () => {
            const column = {...baseColumn, is_auto_increment: true};
            const result = generateColumnDefinition(column, 'mariadb');
            expect(result).toBe('  `id` INT NOT NULL AUTO_INCREMENT');
        });

        it('should convert to INTEGER PRIMARY KEY AUTOINCREMENT for SQLite', () => {
            const column = {...baseColumn, is_auto_increment: true};
            const result = generateColumnDefinition(column, 'sqlite');
            expect(result).toContain('INTEGER PRIMARY KEY AUTOINCREMENT');
            expect(result).not.toContain('INT NOT NULL AUTO_INCREMENT');
        });

        it('should convert to SERIAL for PostgreSQL', () => {
            const column = {...baseColumn, is_auto_increment: true};
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toContain('SERIAL');
            expect(result).not.toContain('INT NOT NULL AUTO_INCREMENT');
        });

        it('should use BIGSERIAL for bigint auto-increment on PostgreSQL (#840)', () => {
            const column = {...baseColumn, data_type: 'bigint', is_auto_increment: true};
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "id" BIGSERIAL NOT NULL');
        });

        it('should use SMALLSERIAL for smallint auto-increment on PostgreSQL (#840)', () => {
            const column = {...baseColumn, data_type: 'smallint', is_auto_increment: true};
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "id" SMALLSERIAL NOT NULL');
        });

        it('should use SERIAL for integer auto-increment on PostgreSQL (#840)', () => {
            const column = {...baseColumn, data_type: 'integer', is_auto_increment: true};
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "id" SERIAL NOT NULL');
        });

        it('should handle VARCHAR with length', () => {
            const column = {...baseColumn, data_type: 'VARCHAR(255)'};
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe('  `id` VARCHAR(255) NOT NULL');
        });

        it('should append character_maximum_length to bare varchar/char types (#840)', () => {
            // The backend reports the base type and the length separately; the
            // generator must synthesize varchar(n)/char(n) when only the bare type
            // arrives with a character_maximum_length value.
            const column: TableColumn = {
                ...baseColumn,
                data_type: 'character varying',
                character_maximum_length: 50,
            };
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "id" character varying(50) NOT NULL');
        });

        it('should not duplicate the length when data_type already contains it (#840)', () => {
            // MySQL column_type already carries the length; don't append again.
            const column: TableColumn = {
                ...baseColumn,
                data_type: 'varchar(100)',
                character_maximum_length: 100,
            };
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe('  `id` varchar(100) NOT NULL');
            expect(result).not.toContain('(100)(100)');
        });

        it('should render numeric precision and scale (#840)', () => {
            const column: TableColumn = {
                ...baseColumn,
                data_type: 'numeric',
                numeric_precision: 10,
                numeric_scale: 2,
            };
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "id" numeric(10,2) NOT NULL');
        });

        it('should render numeric precision without scale (#840)', () => {
            const column: TableColumn = {
                ...baseColumn,
                data_type: 'numeric',
                numeric_precision: 10,
                numeric_scale: 0,
            };
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "id" numeric(10,0) NOT NULL');
        });

        it('should render decimal precision and scale (#840)', () => {
            const column: TableColumn = {
                ...baseColumn,
                data_type: 'decimal',
                numeric_precision: 8,
                numeric_scale: 3,
            };
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe('  `id` decimal(8,3) NOT NULL');
        });

        it('should not append precision to a type that already has it (#840)', () => {
            const column: TableColumn = {
                ...baseColumn,
                data_type: 'numeric(10,2)',
                numeric_precision: 10,
                numeric_scale: 2,
            };
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "id" numeric(10,2) NOT NULL');
            expect(result).not.toContain('(10,2)(10,2)');
        });

        it('should leave bare numeric types alone when precision is absent (#840)', () => {
            const column: TableColumn = {...baseColumn, data_type: 'numeric'};
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "id" numeric NOT NULL');
        });

        it('should handle custom column names with special characters', () => {
            const column = {...baseColumn, name: 'user_name'};
            const result = generateColumnDefinition(column, 'postgresql');
            expect(result).toBe('  "user_name" INT NOT NULL');
        });

        it('should handle columns with both default and constraints', () => {
            const column = {
                ...baseColumn,
                is_nullable: false,
                default_value: 'CURRENT_TIMESTAMP',
            };
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe('  `id` INT NOT NULL DEFAULT CURRENT_TIMESTAMP');
        });

        it('should preserve data type case', () => {
            const column = {...baseColumn, data_type: 'datetime'};
            const result = generateColumnDefinition(column, 'mysql');
            expect(result).toBe('  `id` datetime NOT NULL');
        });
    });

    describe('MySQL column types', () => {
        const column = (overrides: Partial<TableColumn>): TableColumn => ({
            name: 'c',
            data_type: 'int',
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
            default_value: null,
            ...overrides,
        });
        const mysqlCaps = makeCaps({
            identifier_quote: '`',
            auto_increment_keyword: 'AUTO_INCREMENT',
            sql_dialect: 'mysql',
        });

        it('should keep the length, precision and size from the full type', () => {
            const cases: Array<[string, string]> = [
                ['datetime', 'datetime(3)'],
                ['varbinary', 'varbinary(16)'],
                ['binary', 'binary(2)'],
                ['bit', 'bit(8)'],
                ['float', 'float(7,3)'],
                ['tinyint', 'tinyint(1)'],
            ];
            for (const [data_type, full_type] of cases) {
                const result = generateColumnDefinition(column({data_type, full_type}), 'mysql');
                expect(result).toBe(`  \`c\` ${full_type}`);
            }
        });

        it('should keep UNSIGNED and ZEROFILL', () => {
            const id = column({
                name: 'id',
                full_type: 'int unsigned',
                is_nullable: false,
                is_auto_increment: true,
            });
            expect(generateColumnDefinition(id, mysqlCaps)).toBe(
                '  `id` int unsigned NOT NULL AUTO_INCREMENT',
            );
            const qty = column({data_type: 'smallint', full_type: 'smallint(5) unsigned zerofill'});
            expect(generateColumnDefinition(qty, 'mariadb')).toBe(
                '  `c` smallint(5) unsigned zerofill',
            );
        });

        it('should restate ON UPDATE after the default', () => {
            const created = column({
                data_type: 'datetime',
                full_type: 'datetime(3)',
                is_nullable: false,
                default_value: 'CURRENT_TIMESTAMP(3)',
                default_sql: 'CURRENT_TIMESTAMP(3)',
                on_update: 'CURRENT_TIMESTAMP(3)',
                comment: 'last change',
            });
            expect(generateColumnDefinition(created, mysqlCaps)).toBe(
                "  `c` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3) COMMENT 'last change'",
            );
        });

        it('should say NULL for a nullable TIMESTAMP', () => {
            const seen = column({data_type: 'timestamp', full_type: 'timestamp(6)'});
            expect(generateColumnDefinition(seen, 'mysql')).toBe('  `c` timestamp(6) NULL');
            const datetime = column({data_type: 'datetime'});
            expect(generateColumnDefinition(datetime, 'mysql')).toBe('  `c` datetime');
        });

        it('should keep a known SRID and drop the unknown-SRID marker', () => {
            const known = column({data_type: 'point', full_type: 'point SRID 4326'});
            expect(generateColumnDefinition(known, 'mysql')).toBe('  `c` point SRID 4326');
            const unknown = column({data_type: 'point', full_type: 'point SRID unknown'});
            expect(generateColumnDefinition(unknown, 'mysql')).toBe('  `c` point');
        });
    });

    describe('generatePrimaryKeyConstraint', () => {
        it('should return null when no primary key columns', () => {
            const columns: TableColumn[] = [
                {
                    name: 'name',
                    data_type: 'VARCHAR(100)',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            expect(generatePrimaryKeyConstraint(columns, 'mysql')).toBeNull();
        });

        it('should return a constraint for a SQLite key that is not auto-increment', () => {
            const columns: TableColumn[] = [
                {
                    name: 'id',
                    data_type: 'INT',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            expect(generatePrimaryKeyConstraint(columns, 'sqlite')).toBe('  PRIMARY KEY ("id")');
        });

        it('should return null for SQLite when an auto-increment column carries the key inline', () => {
            const columns: TableColumn[] = [
                {
                    name: 'id',
                    data_type: 'INTEGER',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: true,
                    default_value: null,
                },
            ];
            expect(generatePrimaryKeyConstraint(columns, 'sqlite')).toBeNull();
        });

        it('should generate single column primary key for MySQL', () => {
            const columns: TableColumn[] = [
                {
                    name: 'id',
                    data_type: 'INT',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const result = generatePrimaryKeyConstraint(columns, 'mysql');
            expect(result).toBe('  PRIMARY KEY (`id`)');
        });

        it('should generate composite primary key', () => {
            const columns: TableColumn[] = [
                {
                    name: 'order_id',
                    data_type: 'INT',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: null,
                },
                {
                    name: 'product_id',
                    data_type: 'INT',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const result = generatePrimaryKeyConstraint(columns, 'mysql');
            expect(result).toBe('  PRIMARY KEY (`order_id`, `product_id`)');
        });

        it('should use double quotes for PostgreSQL', () => {
            const columns: TableColumn[] = [
                {
                    name: 'id',
                    data_type: 'INT',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const result = generatePrimaryKeyConstraint(columns, 'postgresql');
            expect(result).toBe('  PRIMARY KEY ("id")');
        });

        it('should handle mixed PK and non-PK columns', () => {
            const columns: TableColumn[] = [
                {
                    name: 'id',
                    data_type: 'INT',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: null,
                },
                {
                    name: 'name',
                    data_type: 'VARCHAR(100)',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
                {
                    name: 'code',
                    data_type: 'VARCHAR(50)',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const result = generatePrimaryKeyConstraint(columns, 'mysql');
            expect(result).toBe('  PRIMARY KEY (`id`, `code`)');
        });
    });

    describe('generateForeignKeyConstraints', () => {
        it('should keep the ON DELETE and ON UPDATE rules once per constraint', () => {
            const rules = {on_delete: 'CASCADE', on_update: 'SET NULL'};
            const foreignKeys: ForeignKey[] = [
                {name: 'fk', column_name: 'a', ref_table: 'p', ref_column: 'x', ...rules},
                {name: 'fk', column_name: 'b', ref_table: 'p', ref_column: 'y', ...rules},
            ];
            expect(generateForeignKeyConstraints(foreignKeys, '`')).toEqual([
                '  CONSTRAINT `fk` FOREIGN KEY (`a`, `b`) REFERENCES `p` (`x`, `y`)' +
                    ' ON DELETE CASCADE ON UPDATE SET NULL',
            ]);
        });

        it.each([
            ['RESTRICT', ' ON DELETE RESTRICT'],
            ['set default', ' ON DELETE SET DEFAULT'],
            ['NO ACTION', ''],
            [null, ''],
            ['something else', ''],
        ])('should write the ON DELETE rule %s as "%s"', (on_delete, clause) => {
            const foreignKeys: ForeignKey[] = [
                {name: 'fk', column_name: 'a', ref_table: 'p', ref_column: 'x', on_delete},
            ];
            expect(generateForeignKeyConstraints(foreignKeys, '"')).toEqual([
                `  CONSTRAINT "fk" FOREIGN KEY ("a") REFERENCES "p" ("x")${clause}`,
            ]);
        });

        it('should return empty array for no foreign keys', () => {
            expect(generateForeignKeyConstraints([], '`')).toEqual([]);
        });

        it('should generate single foreign key constraint', () => {
            const foreignKeys: ForeignKey[] = [
                {name: 'fk_user', column_name: 'user_id', ref_table: 'users', ref_column: 'id'},
            ];
            const result = generateForeignKeyConstraints(foreignKeys, '`');
            expect(result).toHaveLength(1);
            expect(result[0]).toBe(
                '  CONSTRAINT `fk_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)',
            );
        });

        it('should generate multiple foreign key constraints', () => {
            const foreignKeys: ForeignKey[] = [
                {name: 'fk_user', column_name: 'user_id', ref_table: 'users', ref_column: 'id'},
                {
                    name: 'fk_product',
                    column_name: 'product_id',
                    ref_table: 'products',
                    ref_column: 'id',
                },
            ];
            const result = generateForeignKeyConstraints(foreignKeys, '`');
            expect(result).toHaveLength(2);
            expect(result[0]).toContain('fk_user');
            expect(result[1]).toContain('fk_product');
        });

        it('should group composite foreign keys into one multi-column constraint (#840)', () => {
            const foreignKeys: ForeignKey[] = [
                {
                    name: 'fk_oi_order',
                    column_name: 'order_id',
                    ref_table: 'orders',
                    ref_column: 'order_id',
                    seq_in_fk: 1,
                },
                {
                    name: 'fk_oi_order',
                    column_name: 'seq',
                    ref_table: 'orders',
                    ref_column: 'seq',
                    seq_in_fk: 2,
                },
                {
                    name: 'fk_oi_product',
                    column_name: 'product_id',
                    ref_table: 'products',
                    ref_column: 'id',
                    seq_in_fk: 1,
                },
            ];
            const result = generateForeignKeyConstraints(foreignKeys, '"');
            expect(result).toHaveLength(2);
            expect(result[0]).toBe(
                '  CONSTRAINT "fk_oi_order" FOREIGN KEY ("order_id", "seq") REFERENCES "orders" ("order_id", "seq")',
            );
            expect(result[1]).toBe(
                '  CONSTRAINT "fk_oi_product" FOREIGN KEY ("product_id") REFERENCES "products" ("id")',
            );
        });

        it('should order composite FK columns by seq_in_fk regardless of row order (#840)', () => {
            // Backend may return columns out of key order; grouping must sort by seq_in_fk.
            const foreignKeys: ForeignKey[] = [
                {
                    name: 'fk_comp',
                    column_name: 'b',
                    ref_table: 'ref_t',
                    ref_column: 'y',
                    seq_in_fk: 2,
                },
                {
                    name: 'fk_comp',
                    column_name: 'a',
                    ref_table: 'ref_t',
                    ref_column: 'x',
                    seq_in_fk: 1,
                },
            ];
            const result = generateForeignKeyConstraints(foreignKeys, '"');
            expect(result).toHaveLength(1);
            expect(result[0]).toBe(
                '  CONSTRAINT "fk_comp" FOREIGN KEY ("a", "b") REFERENCES "ref_t" ("x", "y")',
            );
        });

        it('should fall back to row order for composite FK columns lacking seq_in_fk (#840)', () => {
            // Older backends/plugins without seq_in_fk: preserve input order as a stable fallback.
            const foreignKeys: ForeignKey[] = [
                {name: 'fk_comp', column_name: 'a', ref_table: 'ref_t', ref_column: 'x'},
                {name: 'fk_comp', column_name: 'b', ref_table: 'ref_t', ref_column: 'y'},
            ];
            const result = generateForeignKeyConstraints(foreignKeys, '"');
            expect(result).toHaveLength(1);
            expect(result[0]).toBe(
                '  CONSTRAINT "fk_comp" FOREIGN KEY ("a", "b") REFERENCES "ref_t" ("x", "y")',
            );
        });

        it('should use double quotes for PostgreSQL', () => {
            const foreignKeys: ForeignKey[] = [
                {name: 'fk_user', column_name: 'user_id', ref_table: 'users', ref_column: 'id'},
            ];
            const result = generateForeignKeyConstraints(foreignKeys, '"');
            expect(result[0]).toBe(
                '  CONSTRAINT "fk_user" FOREIGN KEY ("user_id") REFERENCES "users" ("id")',
            );
        });

        it('should handle foreign keys with underscore names', () => {
            const foreignKeys: ForeignKey[] = [
                {
                    name: 'fk_user_profile_id',
                    column_name: 'user_profile_id',
                    ref_table: 'user_profiles',
                    ref_column: 'profile_id',
                },
            ];
            const result = generateForeignKeyConstraints(foreignKeys, '`');
            expect(result[0]).toContain('`user_profile_id`');
            expect(result[0]).toContain('`user_profiles`');
        });

        it('qualifies a table referenced in another schema or database', () => {
            const fk: ForeignKey = {
                name: 'fk_crm_customer',
                column_name: 'crm_customer_id',
                ref_table: 'customers',
                ref_column: 'id',
                ref_schema: 'crm',
            };
            expect(generateForeignKeyConstraints([fk], '`', 'shop')[0]).toContain(
                'REFERENCES `crm`.`customers` (`id`)',
            );
            expect(generateForeignKeyConstraints([fk], '`')[0]).toContain('`crm`.`customers`');
            expect(generateForeignKeyConstraints([fk], '"', 'crm')[0]).toContain(
                'REFERENCES "customers" ("id")',
            );
        });
    });

    describe('generateIndexStatements', () => {
        const tableName = 'users';

        it('should return empty array for no indexes', () => {
            expect(generateIndexStatements([], tableName, '`')).toEqual([]);
        });

        it('should skip primary key indexes', () => {
            const indexes: Index[] = [
                {name: 'PRIMARY', column_name: 'id', is_unique: true, is_primary: true},
            ];
            expect(generateIndexStatements(indexes, tableName, '`')).toEqual([]);
        });

        it('should generate unique index statement', () => {
            const indexes: Index[] = [
                {name: 'uk_email', column_name: 'email', is_unique: true, is_primary: false},
            ];
            const result = generateIndexStatements(indexes, tableName, '`');
            expect(result).toHaveLength(1);
            expect(result[0]).toBe('CREATE UNIQUE INDEX `uk_email` ON `users` (`email`);');
        });

        it('should generate non-unique index statement', () => {
            const indexes: Index[] = [
                {name: 'idx_name', column_name: 'name', is_unique: false, is_primary: false},
            ];
            const result = generateIndexStatements(indexes, tableName, '`');
            expect(result).toHaveLength(1);
            expect(result[0]).toBe('CREATE INDEX `idx_name` ON `users` (`name`);');
        });

        it('should generate a single statement for composite indexes', () => {
            const indexes: Index[] = [
                {
                    name: 'idx_orders_lookup',
                    column_name: 'customer_id',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 1,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'status',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 2,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'created_at',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 3,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'id',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 4,
                },
            ];
            const result = generateIndexStatements(indexes, 'orders', '`');
            expect(result).toEqual([
                'CREATE INDEX `idx_orders_lookup` ON `orders` (`customer_id`, `status`, `created_at`, `id`);',
            ]);
        });

        it('should order composite index columns by sequence', () => {
            const indexes: Index[] = [
                {
                    name: 'idx_orders_lookup',
                    column_name: 'id',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 4,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'customer_id',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 1,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'created_at',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 3,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'status',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 2,
                },
            ];
            const result = generateIndexStatements(indexes, 'orders', '`');
            expect(result[0]).toBe(
                'CREATE INDEX `idx_orders_lookup` ON `orders` (`customer_id`, `status`, `created_at`, `id`);',
            );
        });

        it('should generate a single statement for composite unique indexes', () => {
            const indexes: Index[] = [
                {
                    name: 'uk_user_email_scope',
                    column_name: 'email',
                    is_unique: true,
                    is_primary: false,
                    seq_in_index: 1,
                },
                {
                    name: 'uk_user_email_scope',
                    column_name: 'account_id',
                    is_unique: true,
                    is_primary: false,
                    seq_in_index: 2,
                },
            ];
            const result = generateIndexStatements(indexes, tableName, '`');
            expect(result).toEqual([
                'CREATE UNIQUE INDEX `uk_user_email_scope` ON `users` (`email`, `account_id`);',
            ]);
        });

        it('should generate multiple index statements', () => {
            const indexes: Index[] = [
                {name: 'uk_email', column_name: 'email', is_unique: true, is_primary: false},
                {name: 'idx_name', column_name: 'name', is_unique: false, is_primary: false},
                {
                    name: 'idx_created',
                    column_name: 'created_at',
                    is_unique: false,
                    is_primary: false,
                },
            ];
            const result = generateIndexStatements(indexes, tableName, '`');
            expect(result).toHaveLength(3);
            expect(result[0]).toContain('UNIQUE');
            expect(result[1]).not.toContain('UNIQUE');
            expect(result[2]).not.toContain('UNIQUE');
        });

        it('should use double quotes for PostgreSQL', () => {
            const indexes: Index[] = [
                {name: 'idx_name', column_name: 'name', is_unique: false, is_primary: false},
            ];
            const result = generateIndexStatements(indexes, tableName, '"');
            expect(result[0]).toBe('CREATE INDEX "idx_name" ON "users" ("name");');
        });

        it('should mix unique and non-unique indexes correctly', () => {
            const indexes: Index[] = [
                {name: 'PRIMARY', column_name: 'id', is_unique: true, is_primary: true},
                {name: 'uk_email', column_name: 'email', is_unique: true, is_primary: false},
                {name: 'idx_name', column_name: 'name', is_unique: false, is_primary: false},
            ];
            const result = generateIndexStatements(indexes, tableName, '`');
            expect(result).toHaveLength(2); // PRIMARY skipped
            expect(result[0]).toContain('UNIQUE');
            expect(result[1]).not.toContain('UNIQUE');
        });

        it('should not identifier-quote expression columns', () => {
            const indexes: Index[] = [
                {
                    name: 'idx_lower_email',
                    column_name: 'lower(email)',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 1,
                    is_expression: true,
                },
                {
                    name: 'idx_mixed',
                    column_name: 'status',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 1,
                },
                {
                    name: 'idx_mixed',
                    column_name: 'lower(email)',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 2,
                    is_expression: true,
                },
            ];
            const result = generateIndexStatements(indexes, tableName, '"');
            expect(result).toContain('CREATE INDEX "idx_lower_email" ON "users" (lower(email));');
            expect(result).toContain(
                'CREATE INDEX "idx_mixed" ON "users" ("status", lower(email));',
            );
        });
    });

    describe('generateCreateTableSQL', () => {
        const columns: TableColumn[] = [
            {
                name: 'id',
                data_type: 'INT',
                is_pk: true,
                is_nullable: false,
                is_auto_increment: true,
                default_value: null,
            },
            {
                name: 'name',
                data_type: 'VARCHAR(100)',
                is_pk: false,
                is_nullable: false,
                is_auto_increment: false,
                default_value: null,
            },
            {
                name: 'email',
                data_type: 'VARCHAR(255)',
                is_pk: false,
                is_nullable: true,
                is_auto_increment: false,
                default_value: null,
            },
        ];

        it("qualifies foreign keys to another schema than the table's", () => {
            const fk: ForeignKey = {
                name: 'bills_cat_fk',
                column_name: 'name',
                ref_table: 'cats',
                ref_column: 'name',
                ref_schema: 'public',
            };
            const sql = (schema: string) =>
                generateCreateTableSQL('bills', columns, [fk], [], 'postgres', null, schema);
            expect(sql('billing')).toContain('REFERENCES "public"."cats" ("name")');
            expect(sql('public')).toContain('REFERENCES "cats" ("name")');
        });

        it('should generate complete CREATE TABLE for MySQL', () => {
            const result = generateCreateTableSQL('users', columns, [], [], 'mysql');
            expect(result).toContain('CREATE TABLE `users` (');
            expect(result).toContain('`id` INT NOT NULL AUTO_INCREMENT');
            expect(result).toContain('`name` VARCHAR(100) NOT NULL');
            expect(result).toContain('`email` VARCHAR(255)');
            expect(result).toContain('PRIMARY KEY (`id`)');
            expect(result).toContain(');');
        });

        it('should generate CREATE TABLE with foreign keys', () => {
            const foreignKeys: ForeignKey[] = [
                {
                    name: 'fk_parent',
                    column_name: 'parent_id',
                    ref_table: 'parents',
                    ref_column: 'id',
                },
            ];
            const result = generateCreateTableSQL('children', columns, foreignKeys, [], 'mysql');
            expect(result).toContain('CONSTRAINT `fk_parent` FOREIGN KEY (`parent_id`)');
            expect(result).toContain('REFERENCES `parents` (`id`)');
        });

        it('should generate CREATE TABLE with indexes', () => {
            const indexes: Index[] = [
                {name: 'idx_name', column_name: 'name', is_unique: false, is_primary: false},
            ];
            const result = generateCreateTableSQL('users', columns, [], indexes, 'mysql');
            expect(result).toContain('CREATE INDEX `idx_name` ON `users` (`name`);');
        });

        it('should generate CREATE TABLE with composite indexes', () => {
            const indexes: Index[] = [
                {
                    name: 'idx_orders_lookup',
                    column_name: 'customer_id',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 1,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'status',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 2,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'created_at',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 3,
                },
                {
                    name: 'idx_orders_lookup',
                    column_name: 'id',
                    is_unique: false,
                    is_primary: false,
                    seq_in_index: 4,
                },
            ];
            const result = generateCreateTableSQL('orders', columns, [], indexes, 'mysql');
            expect(result).toContain(
                'CREATE INDEX `idx_orders_lookup` ON `orders` (`customer_id`, `status`, `created_at`, `id`);',
            );
            expect(result).not.toContain(
                'CREATE INDEX `idx_orders_lookup` ON `orders` (`status`);',
            );
        });

        it('should generate complete SQL for PostgreSQL', () => {
            const result = generateCreateTableSQL('users', columns, [], [], 'postgresql');
            expect(result).toContain('CREATE TABLE "users" (');
            expect(result).toContain('"id" SERIAL');
            expect(result).toContain('PRIMARY KEY ("id")');
        });

        it('should preserve MySQL table and column comments', () => {
            const commentedColumns: TableColumn[] = [
                {
                    ...columns[1],
                    comment: "Customer's display name",
                },
            ];
            const result = generateCreateTableSQL(
                'users',
                commentedColumns,
                [],
                [],
                'mysql',
                "Application's users",
            );
            expect(result).toContain(
                "`name` VARCHAR(100) NOT NULL COMMENT 'Customer''s display name'",
            );
            expect(result).toContain(") COMMENT='Application''s users';");
        });

        it.each(['mysql', 'mariadb', makeCaps({sql_dialect: 'mysql'})])(
            'should escape backslashes in MySQL comments (driver %#)',
            (driver) => {
                const sql = generateCreateTableSQL(
                    'users',
                    [{...columns[1], comment: 'C:\\new\\'}],
                    [],
                    [],
                    driver,
                    "Bob's dir\\",
                );

                expect(sql).toContain("COMMENT 'C:\\\\new\\\\'");
                expect(sql).toContain("COMMENT='Bob''s dir\\\\'");
            },
        );

        it('should keep backslashes as they are in PostgreSQL comments', () => {
            const sql = generateCreateTableSQL(
                'users',
                [{...columns[1], comment: 'C:\\new\\'}],
                [],
                [],
                'postgres',
                'dir\\',
            );

            expect(sql).toContain("IS 'C:\\new\\';");
            expect(sql).toContain("IS 'dir\\';");
        });

        it('should preserve PostgreSQL table and column comments', () => {
            const commentedColumns: TableColumn[] = [
                {
                    ...columns[1],
                    comment: "Customer's display name",
                },
            ];
            const result = generateCreateTableSQL(
                'users',
                commentedColumns,
                [],
                [],
                'postgresql',
                "Application's users",
            );
            expect(result).toContain("COMMENT ON TABLE \"users\" IS 'Application''s users';");
            expect(result).toContain(
                'COMMENT ON COLUMN "users"."name" IS \'Customer\'\'s display name\';',
            );
        });

        it('should not emit unsupported comment syntax for SQLite', () => {
            const commentedColumns: TableColumn[] = [{...columns[1], comment: 'Display name'}];
            const result = generateCreateTableSQL(
                'users',
                commentedColumns,
                [],
                [],
                'sqlite',
                'Application users',
            );
            expect(result).not.toContain('COMMENT');
        });

        it('should generate complete SQL for SQLite', () => {
            const result = generateCreateTableSQL('users', columns, [], [], 'sqlite');
            expect(result).toContain('CREATE TABLE "users" (');
            expect(result).toContain('INTEGER PRIMARY KEY AUTOINCREMENT');
            expect(result).not.toContain('PRIMARY KEY ("id")'); // SQLite handles PK in column def
        });

        it('should keep the primary key of a SQLite table without AUTOINCREMENT', () => {
            // What the SQLite driver reports for `id INTEGER PRIMARY KEY, name TEXT`.
            const sqliteColumns: TableColumn[] = [
                {
                    name: 'id',
                    data_type: 'INTEGER',
                    is_pk: true,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
                {
                    name: 'name',
                    data_type: 'TEXT',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const result = generateCreateTableSQL('users', sqliteColumns, [], [], 'sqlite');
            expect(result).toBe(
                'CREATE TABLE "users" (\n  "id" INTEGER,\n  "name" TEXT,\n  PRIMARY KEY ("id")\n);',
            );
        });

        it('should keep a composite SQLite primary key', () => {
            const pairColumns: TableColumn[] = [
                {
                    name: 'a',
                    data_type: 'TEXT',
                    is_pk: true,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
                {
                    name: 'b',
                    data_type: 'INTEGER',
                    is_pk: true,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const result = generateCreateTableSQL('pair', pairColumns, [], [], 'sqlite');
            expect(result).toContain('  PRIMARY KEY ("a", "b")');
        });

        it('should handle empty columns array', () => {
            const result = generateCreateTableSQL('empty', [], [], [], 'mysql');
            expect(result).toContain('CREATE TABLE `empty` (');
            expect(result).toContain(');');
        });

        it('should handle table names with special characters', () => {
            const result = generateCreateTableSQL('user_profiles', columns, [], [], 'mysql');
            expect(result).toContain('CREATE TABLE `user_profiles` (');
        });

        it('should handle all database drivers', () => {
            const drivers: DatabaseDriver[] = ['mysql', 'mariadb', 'postgresql', 'sqlite'];
            drivers.forEach((driver) => {
                const result = generateCreateTableSQL('test', columns, [], [], driver);
                expect(result).toContain('CREATE TABLE');
                expect(result.length).toBeGreaterThan(0);
            });
        });

        it('should format with proper line breaks', () => {
            const result = generateCreateTableSQL('users', columns, [], [], 'mysql');
            const lines = result.split('\n');
            expect(lines[0]).toBe('CREATE TABLE `users` (');
            expect(lines[lines.length - 1]).toBe(');');
        });

        it('should ignore the full type and ON UPDATE outside MySQL', () => {
            const reported: TableColumn[] = [
                {
                    name: 'id',
                    data_type: 'bigint',
                    full_type: 'bigint',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: true,
                    default_value: null,
                },
                {
                    name: 'name',
                    data_type: 'character varying',
                    full_type: 'character varying(80)',
                    character_maximum_length: 80,
                    is_pk: false,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: "'x'::character varying",
                },
                {
                    name: 'price',
                    data_type: 'numeric',
                    full_type: 'numeric(10,2)',
                    numeric_precision: 10,
                    numeric_scale: 2,
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
                {
                    name: 'seen',
                    data_type: 'timestamp with time zone',
                    full_type: 'timestamp(3) with time zone',
                    on_update: 'now()',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: 'now()',
                },
                {
                    name: 'at',
                    data_type: 'timestamp',
                    full_type: 'timestamp(0)',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const postgres = [
                'CREATE TABLE "t" (',
                '  "id" BIGSERIAL NOT NULL,',
                '  "name" character varying(80) NOT NULL DEFAULT \'x\'::character varying,',
                '  "price" numeric(10,2),',
                '  "seen" timestamp with time zone DEFAULT now(),',
                '  "at" timestamp,',
                '  PRIMARY KEY ("id")',
                ');',
            ].join('\n');
            expect(generateCreateTableSQL('t', reported, [], [], 'postgres')).toBe(postgres);
            const pgPlugin = makeCaps({serial_type: 'SERIAL', sql_dialect: 'postgres'});
            expect(generateCreateTableSQL('t', reported, [], [], pgPlugin)).toBe(postgres);

            const sqlite: TableColumn[] = [
                {...reported[0], data_type: 'INTEGER', full_type: 'INTEGER'},
                {...reported[1], data_type: 'VARCHAR(80)', full_type: 'VARCHAR(80) COLLATE x'},
                reported[4],
            ];
            expect(generateCreateTableSQL('t', sqlite, [], [], 'sqlite')).toBe(
                [
                    'CREATE TABLE "t" (',
                    '  "id" INTEGER PRIMARY KEY AUTOINCREMENT,',
                    '  "name" VARCHAR(80) NOT NULL DEFAULT \'x\'::character varying,',
                    '  "at" timestamp',
                    ');',
                ].join('\n'),
            );
        });

        it('should separate indexes with blank line', () => {
            const indexes: Index[] = [
                {name: 'idx_name', column_name: 'name', is_unique: false, is_primary: false},
            ];
            const result = generateCreateTableSQL('users', columns, [], indexes, 'mysql');
            const parts = result.split('\n\n');
            expect(parts).toHaveLength(2);
        });
    });

    // CapabilityCapabilities-based API tests
    describe('getIdentifierQuote with DriverCapabilities', () => {
        it('should use identifier_quote from capabilities', () => {
            expect(getIdentifierQuote(makeCaps({identifier_quote: '`'}))).toBe('`');
        });

        it('should default to double quote when identifier_quote is empty', () => {
            expect(getIdentifierQuote(makeCaps({identifier_quote: ''}))).toBe('"');
        });

        it('should use double quote from capabilities', () => {
            expect(getIdentifierQuote(makeCaps({identifier_quote: '"'}))).toBe('"');
        });
    });

    describe('generateColumnDefinition with DriverCapabilities', () => {
        const baseColumn: TableColumn = {
            name: 'id',
            data_type: 'INT',
            is_pk: true,
            is_nullable: false,
            is_auto_increment: false,
            default_value: null,
        };

        it('should use identifier_quote from capabilities', () => {
            const caps = makeCaps({identifier_quote: '`'});
            const result = generateColumnDefinition(baseColumn, caps);
            expect(result).toBe('  `id` INT NOT NULL');
        });

        it('should append auto_increment_keyword when set', () => {
            const caps = makeCaps({
                identifier_quote: '`',
                auto_increment_keyword: 'AUTO_INCREMENT',
            });
            const col = {...baseColumn, is_auto_increment: true};
            const result = generateColumnDefinition(col, caps);
            expect(result).toContain('AUTO_INCREMENT');
        });

        it('should replace type with serial_type for auto-increment', () => {
            const caps = makeCaps({identifier_quote: '"', serial_type: 'SERIAL'});
            const col = {...baseColumn, is_auto_increment: true};
            const result = generateColumnDefinition(col, caps);
            expect(result).toContain('SERIAL');
            expect(result).not.toContain('INT');
        });

        it('should use inline_pk style for auto-increment', () => {
            const caps = makeCaps({
                identifier_quote: '"',
                inline_pk: true,
                auto_increment_keyword: 'AUTOINCREMENT',
            });
            const col = {...baseColumn, is_auto_increment: true};
            const result = generateColumnDefinition(col, caps);
            expect(result).toContain('INTEGER PRIMARY KEY AUTOINCREMENT');
        });

        it('should produce no auto-increment syntax when all capabilities are empty', () => {
            const caps = makeCaps({identifier_quote: '"'});
            const col = {...baseColumn, is_auto_increment: true};
            const result = generateColumnDefinition(col, caps);
            expect(result).not.toContain('AUTO_INCREMENT');
            expect(result).not.toContain('SERIAL');
            expect(result).not.toContain('AUTOINCREMENT');
        });
    });

    describe('generatePrimaryKeyConstraint with DriverCapabilities', () => {
        const pkColumns: TableColumn[] = [
            {
                name: 'id',
                data_type: 'INT',
                is_pk: true,
                is_nullable: false,
                is_auto_increment: false,
                default_value: null,
            },
        ];

        it('should return null when inline_pk is true and an auto-increment column carries the key', () => {
            const caps = makeCaps({identifier_quote: '"', inline_pk: true});
            const autoIncrementPk = [{...pkColumns[0], is_auto_increment: true}];
            expect(generatePrimaryKeyConstraint(autoIncrementPk, caps)).toBeNull();
        });

        it('should return constraint when inline_pk is true but no column is auto-increment', () => {
            const caps = makeCaps({identifier_quote: '"', inline_pk: true});
            expect(generatePrimaryKeyConstraint(pkColumns, caps)).toBe('  PRIMARY KEY ("id")');
        });

        it('should return constraint when inline_pk is false', () => {
            const caps = makeCaps({identifier_quote: '"', inline_pk: false});
            const result = generatePrimaryKeyConstraint(pkColumns, caps);
            expect(result).toBe('  PRIMARY KEY ("id")');
        });

        it('should use identifier_quote from capabilities for PK constraint', () => {
            const caps = makeCaps({identifier_quote: '`', inline_pk: false});
            const result = generatePrimaryKeyConstraint(pkColumns, caps);
            expect(result).toBe('  PRIMARY KEY (`id`)');
        });

        it('should return null when no pk columns even with capabilities', () => {
            const noPkCols: TableColumn[] = [
                {
                    name: 'name',
                    data_type: 'VARCHAR',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const caps = makeCaps({identifier_quote: '"'});
            expect(generatePrimaryKeyConstraint(noPkCols, caps)).toBeNull();
        });
    });

    describe('generateCreateTableSQL with DriverCapabilities', () => {
        const columns: TableColumn[] = [
            {
                name: 'id',
                data_type: 'INT',
                is_pk: true,
                is_nullable: false,
                is_auto_increment: true,
                default_value: null,
            },
            {
                name: 'name',
                data_type: 'VARCHAR(100)',
                is_pk: false,
                is_nullable: false,
                is_auto_increment: false,
                default_value: null,
            },
        ];

        it('should generate SQL for mysql-like capabilities', () => {
            const caps = makeCaps({
                identifier_quote: '`',
                auto_increment_keyword: 'AUTO_INCREMENT',
                inline_pk: false,
            });
            const result = generateCreateTableSQL('users', columns, [], [], caps);
            expect(result).toContain('CREATE TABLE `users` (');
            expect(result).toContain('`id` INT NOT NULL AUTO_INCREMENT');
            expect(result).toContain('PRIMARY KEY (`id`)');
        });

        it('should generate SQL for postgresql-like capabilities', () => {
            const caps = makeCaps({
                identifier_quote: '"',
                serial_type: 'SERIAL',
                inline_pk: false,
            });
            const result = generateCreateTableSQL('users', columns, [], [], caps);
            expect(result).toContain('CREATE TABLE "users" (');
            expect(result).toContain('"id" SERIAL');
            expect(result).toContain('PRIMARY KEY ("id")');
        });

        it('should generate SQL for sqlite-like capabilities', () => {
            const caps = makeCaps({
                identifier_quote: '"',
                auto_increment_keyword: 'AUTOINCREMENT',
                inline_pk: true,
            });
            const result = generateCreateTableSQL('users', columns, [], [], caps);
            expect(result).toContain('CREATE TABLE "users" (');
            expect(result).toContain('INTEGER PRIMARY KEY AUTOINCREMENT');
            expect(result).not.toContain('PRIMARY KEY ("id")');
        });

        describe('names that contain the quote character', () => {
            const oddColumns: TableColumn[] = [
                {
                    name: 'my"id',
                    data_type: 'INT',
                    is_pk: true,
                    is_nullable: false,
                    is_auto_increment: false,
                    default_value: null,
                },
                {
                    name: 'a`b]c',
                    data_type: 'INT',
                    is_pk: false,
                    is_nullable: true,
                    is_auto_increment: false,
                    default_value: null,
                },
            ];
            const fks: ForeignKey[] = [
                {name: 'fk"x', column_name: 'a`b]c', ref_table: 'par"ent', ref_column: 'i"d'},
            ];
            const idx: Index[] = [
                {name: 'ix"1', column_name: 'a`b]c', is_unique: false, is_primary: false},
            ];

            it('doubles a double quote inside double-quoted names', () => {
                const result = generateCreateTableSQL(
                    'odd"table',
                    oddColumns,
                    fks,
                    idx,
                    makeCaps({identifier_quote: '"'}),
                );
                expect(result).toContain('CREATE TABLE "odd""table" (');
                expect(result).toContain('"my""id" INT NOT NULL');
                expect(result).toContain('PRIMARY KEY ("my""id")');
                expect(result).toContain(
                    'CONSTRAINT "fk""x" FOREIGN KEY ("a`b]c") REFERENCES "par""ent" ("i""d")',
                );
                expect(result).toContain('CREATE INDEX "ix""1" ON "odd""table" ("a`b]c");');
            });

            it('doubles a backtick inside backtick-quoted names', () => {
                const result = generateCreateTableSQL('t`1', oddColumns, [], idx, 'mysql');
                expect(result).toContain('CREATE TABLE `t``1` (');
                expect(result).toContain('`a``b]c` INT');
                expect(result).toContain('CREATE INDEX `ix"1` ON `t``1` (`a``b]c`);');
            });

            it('closes bracket-quoted names with ] and doubles ] inside them', () => {
                const result = generateCreateTableSQL(
                    'users',
                    oddColumns,
                    fks,
                    idx,
                    makeCaps({identifier_quote: '['}),
                );
                expect(result).toContain('CREATE TABLE [users] (');
                expect(result).toContain('[my"id] INT NOT NULL');
                expect(result).toContain('[a`b]]c] INT');
                expect(result).toContain('PRIMARY KEY ([my"id])');
                expect(result).toContain('REFERENCES [par"ent] ([i"d])');
                expect(result).toContain('CREATE INDEX [ix"1] ON [users] ([a`b]]c]);');
            });
        });

        it('should generate SQL for unknown driver with no auto-increment capabilities', () => {
            const caps = makeCaps({identifier_quote: '"'});
            const result = generateCreateTableSQL('items', columns, [], [], caps);
            expect(result).toContain('CREATE TABLE "items" (');
            expect(result).not.toContain('AUTO_INCREMENT');
            expect(result).not.toContain('SERIAL');
            expect(result).not.toContain('AUTOINCREMENT');
        });
    });

    describe('generateTableQuerySQL', () => {
        const columns = ['id', 'user-name', 'order'];

        describe('MySQL / MariaDB', () => {
            it.each(['mysql', 'mariadb'] as DatabaseDriver[])(
                'should quote the table and columns with backticks for %s',
                (driver) => {
                    expect(generateTableQuerySQL('select-all', 'my-table', columns, driver)).toBe(
                        'SELECT *\nFROM `my-table`;',
                    );
                    expect(
                        generateTableQuerySQL('select-fields', 'my-table', columns, driver),
                    ).toBe(
                        'SELECT\n  `id`,\n  `user-name`,\n  `order`\nFROM `my-table`\nLIMIT 100;',
                    );
                    expect(generateTableQuerySQL('update', 'my-table', columns, driver)).toBe(
                        'UPDATE `my-table`\nSET\n  `id` = :id,\n  `user-name` = :user_name,\n  `order` = :order\nWHERE 1 = 0;',
                    );
                    expect(generateTableQuerySQL('delete', 'my-table', columns, driver)).toBe(
                        'DELETE\nFROM `my-table`\nWHERE 1 = 0;',
                    );
                },
            );

            it('should qualify the table with the schema (database) when one is given', () => {
                expect(
                    generateTableQuerySQL('select-all', 'my-table', [], 'mysql', 'shop-db'),
                ).toBe('SELECT *\nFROM `shop-db`.`my-table`;');
            });

            it('should use backticks from MySQL driver capabilities', () => {
                const caps = makeCaps({identifier_quote: '`', sql_dialect: 'mysql'});
                expect(generateTableQuerySQL('delete', 'my-table', [], caps)).toBe(
                    'DELETE\nFROM `my-table`\nWHERE 1 = 0;',
                );
            });

            it('should escape backticks inside identifiers', () => {
                expect(generateTableQuerySQL('select-fields', 'a`b', ['c`d'], 'mysql')).toBe(
                    'SELECT\n  `c``d`\nFROM `a``b`\nLIMIT 100;',
                );
            });
        });

        describe('PostgreSQL', () => {
            it('should quote a schema-qualified table and columns with double quotes', () => {
                expect(
                    generateTableQuerySQL('select-all', 'my-table', columns, 'postgres', 'public'),
                ).toBe('SELECT *\nFROM "public"."my-table";');
                expect(
                    generateTableQuerySQL(
                        'select-fields',
                        'my-table',
                        columns,
                        'postgres',
                        'public',
                    ),
                ).toBe(
                    'SELECT\n  "id",\n  "user-name",\n  "order"\nFROM "public"."my-table"\nLIMIT 100;',
                );
                expect(
                    generateTableQuerySQL('update', 'my-table', columns, 'postgres', 'public'),
                ).toBe(
                    'UPDATE "public"."my-table"\nSET\n  "id" = :id,\n  "user-name" = :user_name,\n  "order" = :order\nWHERE 1 = 0;',
                );
                expect(
                    generateTableQuerySQL('delete', 'my-table', columns, 'postgres', 'public'),
                ).toBe('DELETE\nFROM "public"."my-table"\nWHERE 1 = 0;');
            });

            it('should quote a schema name that needs quoting', () => {
                expect(
                    generateTableQuerySQL('select-all', 'Orders', [], 'postgres', 'sales-2024'),
                ).toBe('SELECT *\nFROM "sales-2024"."Orders";');
            });

            it('should use double quotes from PostgreSQL driver capabilities', () => {
                const caps = makeCaps({
                    identifier_quote: '"',
                    sql_dialect: 'postgres',
                    schemas: true,
                });
                expect(
                    generateTableQuerySQL(
                        'select-fields',
                        'my-table',
                        ['user-name'],
                        caps,
                        'public',
                    ),
                ).toBe('SELECT\n  "user-name"\nFROM "public"."my-table"\nLIMIT 100;');
            });

            it('should escape double quotes inside identifiers', () => {
                expect(generateTableQuerySQL('select-all', 'a"b', [], 'postgres', 's"x')).toBe(
                    'SELECT *\nFROM "s""x"."a""b";',
                );
            });
        });

        describe('SQLite', () => {
            it('should quote the table and columns with double quotes and no schema', () => {
                expect(generateTableQuerySQL('select-all', 'my-table', columns, 'sqlite')).toBe(
                    'SELECT *\nFROM "my-table";',
                );
                expect(generateTableQuerySQL('select-fields', 'my-table', columns, 'sqlite')).toBe(
                    'SELECT\n  "id",\n  "user-name",\n  "order"\nFROM "my-table"\nLIMIT 100;',
                );
                expect(generateTableQuerySQL('update', 'my-table', columns, 'sqlite')).toBe(
                    'UPDATE "my-table"\nSET\n  "id" = :id,\n  "user-name" = :user_name,\n  "order" = :order\nWHERE 1 = 0;',
                );
                expect(generateTableQuerySQL('delete', 'my-table', columns, 'sqlite')).toBe(
                    'DELETE\nFROM "my-table"\nWHERE 1 = 0;',
                );
            });

            it('should ignore an empty schema', () => {
                expect(generateTableQuerySQL('select-all', 'my-table', [], 'sqlite', '')).toBe(
                    'SELECT *\nFROM "my-table";',
                );
            });
        });

        it('should use the same table quoting as generateCreateTableSQL', () => {
            const column: TableColumn = {
                name: 'user-name',
                data_type: 'TEXT',
                is_pk: false,
                is_nullable: true,
                is_auto_increment: false,
                default_value: null,
            };
            for (const driver of ['mysql', 'postgres', 'sqlite'] as DatabaseDriver[]) {
                const create = generateCreateTableSQL('my-table', [column], [], [], driver);
                const quotedTable = create
                    .split('\n')[0]
                    .replace('CREATE TABLE ', '')
                    .replace(' (', '');
                expect(generateTableQuerySQL('delete', 'my-table', [], driver)).toBe(
                    `DELETE\nFROM ${quotedTable}\nWHERE 1 = 0;`,
                );
            }
        });

        describe('INSERT', () => {
            it.each([
                ['mysql', undefined, 'INSERT INTO `my-table` (`id`, `user-name`, `order`)'],
                [
                    'postgres',
                    'public',
                    'INSERT INTO "public"."my-table" ("id", "user-name", "order")',
                ],
                ['sqlite', undefined, 'INSERT INTO "my-table" ("id", "user-name", "order")'],
            ] as [DatabaseDriver, string | undefined, string][])(
                'should quote the table and columns for %s',
                (driver, schema, header) => {
                    expect(
                        generateTableQuerySQL('insert', 'my-table', columns, driver, schema),
                    ).toBe(`${header}\nVALUES (:id, :user_name, :order);`);
                },
            );

            it('should match the PostgreSQL example from the issue', () => {
                expect(
                    generateTableQuerySQL(
                        'insert',
                        'customers',
                        ['name', 'email'],
                        'postgres',
                        'public',
                    ),
                ).toBe(
                    'INSERT INTO "public"."customers" ("name", "email")\nVALUES (:name, :email);',
                );
            });

            it('should use the quote from driver capabilities', () => {
                const caps = makeCaps({identifier_quote: '`', sql_dialect: 'mysql'});
                expect(generateTableQuerySQL('insert', 'a`b', ['c`d'], caps)).toBe(
                    'INSERT INTO `a``b` (`c``d`)\nVALUES (:c_d);',
                );
            });

            it('should give columns that sanitize to the same name distinct placeholders', () => {
                const sql = generateTableQuerySQL(
                    'insert',
                    'orders',
                    ['ship-to', 'ship_to'],
                    'sqlite',
                );
                expect(sql).toBe(
                    'INSERT INTO "orders" ("ship-to", "ship_to")\nVALUES (:ship_to, :ship_to_2);',
                );
                expect(extractQueryParams(sql)).toEqual(['ship_to', 'ship_to_2']);
            });
        });

        it('should give UPDATE columns that sanitize to the same name distinct placeholders', () => {
            expect(
                generateTableQuerySQL('update', 'orders', ['ship-to', 'ship_to'], 'sqlite'),
            ).toBe(
                'UPDATE "orders"\nSET\n  "ship-to" = :ship_to,\n  "ship_to" = :ship_to_2\nWHERE 1 = 0;',
            );
        });

        it('should keep the placeholder templates when no columns are known', () => {
            expect(generateTableQuerySQL('select-fields', 'my-table', [], 'postgres')).toBe(
                'SELECT *\nFROM "my-table"\nLIMIT 100;',
            );
            expect(generateTableQuerySQL('insert', 'my-table', [], 'postgres')).toBe(
                'INSERT INTO "my-table" (column)\nVALUES (:column);',
            );
            expect(generateTableQuerySQL('update', 'my-table', [], 'postgres')).toBe(
                'UPDATE "my-table"\nSET column = :column\nWHERE 1 = 0;',
            );
        });
    });
});
