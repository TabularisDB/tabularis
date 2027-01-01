/**
 * SQL Generation utilities for CREATE TABLE statements
 * Supports multiple database drivers with driver-specific syntax,
 * via either legacy string driver IDs or DriverCapabilities objects.
 */

import type {DriverCapabilities} from '@/types/plugins';
import type {ForeignKey, Index} from '@/types/schema';
import type {DatabaseDriver} from './connections';
import {resolveTypeModifiers} from './columnType';
import {quoteIdentifier, quoteIdentifierWith, quoteTableRef} from './identifiers';
import {toUniqueBindParamNames} from './queryParameters';
import {quoteSqlStringWithStyle} from './sqlLiteral';
import type {TableQueryTab} from './tableQueryTemplates';
import {hasUnknownSrid} from './wkt';

export type {ForeignKey, Index, DatabaseDriver};

export interface TableColumn {
    name: string;
    data_type: string;
    is_pk: boolean;
    is_nullable: boolean;
    is_auto_increment: boolean;
    is_generated?: boolean;
    default_value: string | null;
    /** The default as SQL; MySQL reports `default_value` raw (`active`, not `'active'`). */
    default_sql?: string | null;
    character_maximum_length?: number;
    numeric_precision?: number;
    numeric_scale?: number;
    comment?: string | null;
    /** Declared type with its modifiers (`datetime(3)`, `int unsigned`). */
    full_type?: string | null;
    /** `ON UPDATE` expression (MySQL `CURRENT_TIMESTAMP(3)`). */
    on_update?: string | null;
}

interface ResolvedSqlCapabilities {
    quote: string;
    auto_increment_keyword: string;
    serial_type: string;
    inline_pk: boolean;
    comment_syntax: 'mysql' | 'comment-on' | 'none';
    /** MySQL column syntax: the full type and `ON UPDATE` are restated. */
    mysql_columns: boolean;
}

/**
 * Resolves SQL generation capabilities from either a DriverCapabilities object
 * or a legacy string driver ID.
 */
function resolveSqlCapabilities(
    driver: DriverCapabilities | DatabaseDriver,
): ResolvedSqlCapabilities {
    if (typeof driver === 'object') {
        return {
            quote: driver.identifier_quote || '"',
            auto_increment_keyword: driver.auto_increment_keyword || '',
            serial_type: driver.serial_type || '',
            inline_pk: driver.inline_pk ?? false,
            comment_syntax:
                driver.sql_dialect === 'mysql'
                    ? 'mysql'
                    : driver.sql_dialect === 'postgres' || driver.sql_dialect === 'oracle'
                      ? 'comment-on'
                      : 'none',
            mysql_columns: driver.sql_dialect === 'mysql',
        };
    }
    // Legacy string driver IDs
    switch (driver) {
        case 'mysql':
        case 'mariadb':
            return {
                quote: '`',
                auto_increment_keyword: 'AUTO_INCREMENT',
                serial_type: '',
                inline_pk: false,
                comment_syntax: 'mysql',
                mysql_columns: true,
            };
        case 'postgres':
        case 'postgresql':
            return {
                quote: '"',
                auto_increment_keyword: '',
                serial_type: 'SERIAL',
                inline_pk: false,
                comment_syntax: 'comment-on',
                mysql_columns: false,
            };
        case 'sqlite':
            return {
                quote: '"',
                auto_increment_keyword: 'AUTOINCREMENT',
                serial_type: '',
                inline_pk: true,
                comment_syntax: 'none',
                mysql_columns: false,
            };
        default:
            return {
                quote: '"',
                auto_increment_keyword: '',
                serial_type: '',
                inline_pk: false,
                comment_syntax: 'none',
                mysql_columns: false,
            };
    }
}

/**
 * Gets the quote character for identifiers based on driver.
 * Accepts either a DriverCapabilities object (uses identifier_quote) or
 * a legacy string driver ID (MySQL/MariaDB use backticks, others use double quotes).
 */
export function getIdentifierQuote(driver: DriverCapabilities | DatabaseDriver): string {
    if (typeof driver === 'object') {
        return driver.identifier_quote || '"';
    }
    return driver === 'mysql' || driver === 'mariadb' ? '`' : '"';
}

/**
 * Generates column definition SQL for a single column.
 * Accepts either a DriverCapabilities object or a legacy string driver ID.
 * The identifier quote character is derived internally from the driver.
 */

// MySQL reads a backslash in a string as an escape. `COMMENT` takes only a plain
// string literal, so the hex form used for copied values is not an option here.
function commentLiteral(value: string, syntax: ResolvedSqlCapabilities['comment_syntax']): string {
    return quoteSqlStringWithStyle(value, syntax === 'mysql' ? 'mysql' : 'standard');
}

function appendInlineComment(
    definition: string,
    comment: string | null | undefined,
    syntax: ResolvedSqlCapabilities['comment_syntax'],
): string {
    if (!comment || syntax !== 'mysql') return definition;
    return `${definition} COMMENT ${commentLiteral(comment, syntax)}`;
}

/**
 * Resolves a width-aware serial type for the PostgreSQL SERIAL family.
 *
 * PostgreSQL's SERIAL/BIGSERIAL/SMALLSERIAL are syntactic sugar that create a
 * sequence and set a `nextval()` default, but each is tied to a specific integer
 * width: SMALLSERIAL → smallint (2 bytes), SERIAL → integer (4 bytes),
 * BIGSERIAL → bigint (8 bytes). A driver that advertises `serial_type: 'SERIAL'`
 * as a *default* must still pick the matching width for the actual column, or
 * the generated DDL silently narrows a bigint column to a 4-byte integer (#840).
 *
 * Drivers whose `serial_type` is a non-widthed literal (or whose column type is
 * not a recognized integer width) keep the configured `serial_type` verbatim so
 * plugin drivers with their own serial syntax are unaffected.
 */
function resolveSerialType(serialType: string, dataType: string | undefined): string {
    if (!dataType) return serialType;
    const width = dataType.toLowerCase();
    if (serialType.toUpperCase() === 'SERIAL') {
        if (width === 'bigint' || width === 'int8') return 'BIGSERIAL';
        if (width === 'smallint' || width === 'int2') return 'SMALLSERIAL';
        // 'integer' / 'int' / 'int4' (and anything unrecognised) stay as SERIAL.
        return 'SERIAL';
    }
    return serialType;
}

/**
 * The column type for CREATE TABLE. MySQL's full type keeps what the bare name
 * drops: length, fractional seconds, UNSIGNED, ZEROFILL and the SRID.
 */
function columnTypeSql(column: TableColumn, caps: ResolvedSqlCapabilities): string {
    const fullType = column.full_type?.trim();
    // `point SRID unknown` is a marker, not a type: keep the bare type.
    if (caps.mysql_columns && fullType && !hasUnknownSrid(fullType)) return fullType;
    return resolveTypeModifiers(column);
}

/**
 * The nullability clause. A bare MySQL TIMESTAMP is NOT NULL when
 * `explicit_defaults_for_timestamp` is off (5.7's default), so say NULL.
 */
function nullabilitySql(column: TableColumn, caps: ResolvedSqlCapabilities): string {
    if (!column.is_nullable) return ' NOT NULL';
    return caps.mysql_columns && column.data_type.toLowerCase() === 'timestamp' ? ' NULL' : '';
}

/** MySQL's `ON UPDATE CURRENT_TIMESTAMP[(n)]`, which follows the default. */
function onUpdateClause(column: TableColumn, caps: ResolvedSqlCapabilities): string {
    return caps.mysql_columns && column.on_update ? ` ON UPDATE ${column.on_update}` : '';
}

export function generateColumnDefinition(
    column: TableColumn,
    driver: DriverCapabilities | DatabaseDriver,
): string {
    const caps = resolveSqlCapabilities(driver);
    const q = caps.quote;

    if (column.is_auto_increment) {
        if (caps.inline_pk) {
            // Inline PK style (e.g. SQLite): "id" INTEGER PRIMARY KEY AUTOINCREMENT
            // The data type is replaced by INTEGER and the PK constraint is inline.
            return appendInlineComment(
                `  ${quoteIdentifierWith(column.name, q)} INTEGER PRIMARY KEY ${caps.auto_increment_keyword}`.trimEnd(),
                column.comment,
                caps.comment_syntax,
            );
        }

        if (caps.serial_type) {
            // Type replacement style (e.g. PostgreSQL SERIAL): rebuild with a
            // width-aware replacement type. PostgreSQL's SERIAL family is width-tied:
            // smallint → SMALLSERIAL, integer → SERIAL, bigint → BIGSERIAL (#840).
            // Drivers that set serial_type to a fixed literal keep using it verbatim.
            const serialType = resolveSerialType(caps.serial_type, column.data_type);
            let def = `  ${quoteIdentifierWith(column.name, q)} ${serialType}`;
            if (!column.is_nullable) def += ' NOT NULL';
            if (column.default_value !== null && column.default_value !== undefined) {
                def += ` DEFAULT ${column.default_value}`;
            }
            return appendInlineComment(def, column.comment, caps.comment_syntax);
        }
    }

    let def = `  ${quoteIdentifierWith(column.name, q)} ${columnTypeSql(column, caps)}`;
    def += nullabilitySql(column, caps);

    const defaultValue = column.default_sql ?? column.default_value;
    if (defaultValue !== null && defaultValue !== undefined) {
        def += ` DEFAULT ${defaultValue}`;
    }
    def += onUpdateClause(column, caps);

    if (column.is_auto_increment && caps.auto_increment_keyword) {
        // Keyword append style (e.g. MySQL AUTO_INCREMENT)
        def += ` ${caps.auto_increment_keyword}`;
    }

    return appendInlineComment(def, column.comment, caps.comment_syntax);
}

/**
 * Generates the PRIMARY KEY constraint clause.
 * When inline_pk is true (e.g. SQLite), an auto-increment column already carries
 * the key in its column def (INTEGER PRIMARY KEY AUTOINCREMENT), so this returns
 * null; any other key (plain INTEGER PRIMARY KEY, TEXT, composite) still needs it.
 * Accepts either a DriverCapabilities object or a legacy string driver ID.
 * The identifier quote character is derived internally from the driver.
 */
export function generatePrimaryKeyConstraint(
    columns: TableColumn[],
    driver: DriverCapabilities | DatabaseDriver,
): string | null {
    const caps = resolveSqlCapabilities(driver);
    const q = caps.quote;
    const pkColumns = columns.filter((c) => c.is_pk).map((c) => quoteIdentifierWith(c.name, q));

    if (pkColumns.length === 0) return null;
    if (caps.inline_pk && columns.some((c) => c.is_auto_increment)) return null;

    return `  PRIMARY KEY (${pkColumns.join(', ')})`;
}

/**
 * Generates FOREIGN KEY constraint clauses.
 *
 * The backend reports one row per *column* of a (possibly composite) foreign
 * key — rows that share the same `name` belong to the same constraint. Grouping
 * by `name` (and ordering each group's columns by `seq_in_fk`, falling back to
 * input row order) emits one multi-column `CONSTRAINT` clause per unique name,
 * instead of one duplicate-named single-column clause per row (#840).
 */
export function generateForeignKeyConstraints(
    foreignKeys: ForeignKey[],
    quote: string,
    tableSchema?: string | null,
): string[] {
    const grouped = new Map<
        string,
        {
            columns: Array<{
                name: string;
                ref_column: string;
                seq_in_fk?: number;
                position: number;
            }>;
            ref_table: string;
            ref_schema?: string | null;
            on_delete?: string | null;
            on_update?: string | null;
        }
    >();

    foreignKeys.forEach((fk, position) => {
        const existing = grouped.get(fk.name);
        if (existing) {
            existing.columns.push({
                name: fk.column_name,
                ref_column: fk.ref_column,
                seq_in_fk: fk.seq_in_fk,
                position,
            });
            return;
        }
        grouped.set(fk.name, {
            ref_table: fk.ref_table,
            ref_schema: fk.ref_schema,
            on_delete: fk.on_delete,
            on_update: fk.on_update,
            columns: [
                {
                    name: fk.column_name,
                    ref_column: fk.ref_column,
                    seq_in_fk: fk.seq_in_fk,
                    position,
                },
            ],
        });
    });

    const renderIdentifiers = (names: string[]) =>
        names.map((n) => quoteIdentifierWith(n, quote)).join(', ');

    return [...grouped.entries()].map(([name, group]) => {
        const ordered = [...group.columns].sort((a, b) => {
            const aSeq = a.seq_in_fk ?? Number.MAX_SAFE_INTEGER;
            const bSeq = b.seq_in_fk ?? Number.MAX_SAFE_INTEGER;
            if (aSeq !== bSeq) return aSeq - bSeq;
            return a.position - b.position;
        });
        const columns = renderIdentifiers(ordered.map((c) => c.name));
        const refColumns = renderIdentifiers(ordered.map((c) => c.ref_column));
        return (
            `  CONSTRAINT ${quoteIdentifierWith(name, quote)} FOREIGN KEY (${columns}) ` +
            `REFERENCES ${referencedTable(group, quote, tableSchema)} (${refColumns})` +
            referentialActionSql('DELETE', group.on_delete) +
            referentialActionSql('UPDATE', group.on_update)
        );
    });
}

/** `NO ACTION` is what a key without the clause does, so it is left out. */
function referentialActionSql(event: 'DELETE' | 'UPDATE', action?: string | null): string {
    const rule = action?.toUpperCase();
    return rule && ['CASCADE', 'SET NULL', 'SET DEFAULT', 'RESTRICT'].includes(rule)
        ? ` ON ${event} ${rule}`
        : '';
}

/** The referenced table, qualified when it lives in another schema or database. */
function referencedTable(
    fk: {ref_table: string; ref_schema?: string | null},
    quote: string,
    tableSchema: string | null | undefined,
): string {
    const table = quoteIdentifierWith(fk.ref_table, quote);
    if (!fk.ref_schema || fk.ref_schema === tableSchema) return table;
    return `${quoteIdentifierWith(fk.ref_schema, quote)}.${table}`;
}

/**
 * Generates CREATE INDEX statements
 */
export function generateIndexStatements(
    indexes: Index[],
    tableName: string,
    quote: string,
): string[] {
    const statements: string[] = [];
    const groupedIndexes = new Map<
        string,
        {
            name: string;
            is_unique: boolean;
            is_primary: boolean;
            columns: Array<{
                name: string;
                seq_in_index?: number;
                position: number;
                is_expression?: boolean;
            }>;
        }
    >();

    indexes.forEach((idx, position) => {
        const existing = groupedIndexes.get(idx.name);
        if (existing) {
            existing.columns.push({
                name: idx.column_name,
                seq_in_index: idx.seq_in_index,
                position,
                is_expression: idx.is_expression,
            });
            return;
        }

        groupedIndexes.set(idx.name, {
            name: idx.name,
            is_unique: idx.is_unique,
            is_primary: idx.is_primary,
            columns: [
                {
                    name: idx.column_name,
                    seq_in_index: idx.seq_in_index,
                    position,
                    is_expression: idx.is_expression,
                },
            ],
        });
    });

    const renderColumns = (
        columns: Array<{
            name: string;
            seq_in_index?: number;
            position: number;
            is_expression?: boolean;
        }>,
    ) =>
        [...columns]
            .sort((a, b) => {
                const aSeq = a.seq_in_index ?? Number.MAX_SAFE_INTEGER;
                const bSeq = b.seq_in_index ?? Number.MAX_SAFE_INTEGER;
                if (aSeq !== bSeq) return aSeq - bSeq;
                return a.position - b.position;
            })
            .map((col) => (col.is_expression ? col.name : quoteIdentifierWith(col.name, quote)))
            .join(', ');

    const indexGroups = [...groupedIndexes.values()];

    // Unique indexes (excluding primary keys)
    const uniqueIndexes = indexGroups.filter((idx) => idx.is_unique && !idx.is_primary);
    uniqueIndexes.forEach((idx) => {
        statements.push(
            `CREATE UNIQUE INDEX ${quoteIdentifierWith(idx.name, quote)} ON ${quoteIdentifierWith(tableName, quote)} (${renderColumns(idx.columns)});`,
        );
    });

    // Non-unique indexes (excluding primary keys)
    const nonUniqueIndexes = indexGroups.filter((idx) => !idx.is_unique && !idx.is_primary);
    nonUniqueIndexes.forEach((idx) => {
        statements.push(
            `CREATE INDEX ${quoteIdentifierWith(idx.name, quote)} ON ${quoteIdentifierWith(tableName, quote)} (${renderColumns(idx.columns)});`,
        );
    });

    return statements;
}

/**
 * Generates complete CREATE TABLE SQL statement.
 * Accepts either a DriverCapabilities object (preferred, driver-agnostic) or
 * a legacy string driver ID (for backward compatibility).
 */
export function generateCreateTableSQL(
    tableName: string,
    columns: TableColumn[],
    foreignKeys: ForeignKey[],
    indexes: Index[],
    driver: DriverCapabilities | DatabaseDriver,
    tableComment?: string | null,
    tableSchema?: string | null,
): string {
    const caps = resolveSqlCapabilities(driver);
    const quote = caps.quote;
    const lines: string[] = [];

    // Start CREATE TABLE
    lines.push(`CREATE TABLE ${quoteIdentifierWith(tableName, quote)} (`);

    // Column definitions
    const columnDefs = columns.map((col) => generateColumnDefinition(col, driver));

    // Primary key constraint (if not handled in column def)
    const pkConstraint = generatePrimaryKeyConstraint(columns, driver);
    if (pkConstraint) {
        columnDefs.push(pkConstraint);
    }

    // Foreign key constraints
    const fkConstraints = generateForeignKeyConstraints(foreignKeys, quote, tableSchema);
    columnDefs.push(...fkConstraints);

    // Close column definitions
    lines.push(columnDefs.join(',\n'));
    const tableCommentSuffix =
        caps.comment_syntax === 'mysql' && tableComment
            ? ` COMMENT=${commentLiteral(tableComment, caps.comment_syntax)}`
            : '';
    lines.push(`)${tableCommentSuffix};`);

    // Index statements
    const indexStatements = generateIndexStatements(indexes, tableName, quote);
    if (indexStatements.length > 0) {
        lines.push('');
        lines.push(...indexStatements);
    }

    if (caps.comment_syntax === 'comment-on') {
        const commentStatements: string[] = [];
        if (tableComment) {
            commentStatements.push(
                `COMMENT ON TABLE ${quoteIdentifierWith(tableName, quote)} IS ${commentLiteral(tableComment, caps.comment_syntax)};`,
            );
        }
        columns.forEach((column) => {
            if (column.comment) {
                commentStatements.push(
                    `COMMENT ON COLUMN ${quoteIdentifierWith(tableName, quote)}.${quoteIdentifierWith(column.name, quote)} IS ${commentLiteral(column.comment, caps.comment_syntax)};`,
                );
            }
        });
        if (commentStatements.length > 0) {
            lines.push('');
            lines.push(...commentStatements);
        }
    }

    return lines.join('\n');
}

/**
 * Generates the built-in SELECT / INSERT / UPDATE / DELETE templates shown in
 * the Generated SQL view (issue #1131). The table reference (schema-qualified
 * when a schema is given) and every column name are quoted with the driver's
 * identifier quote, like the CREATE TABLE output, so names containing `-`,
 * spaces or reserved words produce valid SQL. INSERT is host-only: plugin
 * template RPCs never receive it.
 */
export function generateTableQuerySQL(
    kind: TableQueryTab | 'insert',
    tableName: string,
    columnNames: string[],
    driver: DriverCapabilities | DatabaseDriver,
    schema?: string | null,
): string {
    const table = quoteTableRef(tableName, driver, schema);
    switch (kind) {
        case 'select-all':
            return `SELECT *\nFROM ${table};`;
        case 'select-fields': {
            if (columnNames.length === 0) return `SELECT *\nFROM ${table}\nLIMIT 100;`;
            const fields = columnNames
                .map((name) => `  ${quoteIdentifier(name, driver)}`)
                .join(',\n');
            return `SELECT\n${fields}\nFROM ${table}\nLIMIT 100;`;
        }
        case 'insert': {
            if (columnNames.length === 0) {
                return `INSERT INTO ${table} (column)\nVALUES (:column);`;
            }
            const fields = columnNames.map((name) => quoteIdentifier(name, driver)).join(', ');
            const values = toUniqueBindParamNames(columnNames)
                .map((param) => `:${param}`)
                .join(', ');
            return `INSERT INTO ${table} (${fields})\nVALUES (${values});`;
        }
        case 'update': {
            if (columnNames.length === 0) {
                return `UPDATE ${table}\nSET column = :column\nWHERE 1 = 0;`;
            }
            const params = toUniqueBindParamNames(columnNames);
            const setClauses = columnNames
                .map((name, i) => `  ${quoteIdentifier(name, driver)} = :${params[i]}`)
                .join(',\n');
            return `UPDATE ${table}\nSET\n${setClauses}\nWHERE 1 = 0;`;
        }
        case 'delete':
            return `DELETE\nFROM ${table}\nWHERE 1 = 0;`;
    }
}
