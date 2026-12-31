import {describe, expect, it, vi} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import type {ForeignKey, Index, TableColumn} from '@/types/schema';
import {
    buildBatchInsertStatements,
    buildForeignKeyGroupSampleQuery,
    buildForeignKeySampleQuery,
    findUniqueKeys,
    generateTestRows,
    groupForeignKeys,
    keepRowidInserted,
    markSqliteRowidColumn,
    parseEnumValues,
    RepeatedUniqueKeyError,
    splitEnumDraft,
    suggestColumnGenerator,
    transactionStatementsForDriver,
    type ColumnGeneratorConfig,
    type DriverRef,
} from '@/utils/testRowGenerator';

const SAMPLE_COLUMNS: TableColumn[] = [
    {
        name: 'id',
        data_type: 'integer',
        is_pk: true,
        is_nullable: false,
        is_auto_increment: true,
    },
    {
        name: 'email',
        data_type: 'varchar',
        full_type: 'varchar(120)',
        is_pk: false,
        is_nullable: false,
        is_auto_increment: false,
        character_maximum_length: 120,
    },
    {
        name: 'full_name',
        data_type: 'text',
        is_pk: false,
        is_nullable: true,
        is_auto_increment: false,
    },
    {
        name: 'age',
        data_type: 'integer',
        is_pk: false,
        is_nullable: false,
        is_auto_increment: false,
    },
    {
        name: 'status',
        data_type: 'enum',
        full_type: "enum('active','pending','disabled')",
        is_pk: false,
        is_nullable: false,
        is_auto_increment: false,
    },
    {
        name: 'is_verified',
        data_type: 'boolean',
        is_pk: false,
        is_nullable: false,
        is_auto_increment: false,
    },
    {
        name: 'org_id',
        data_type: 'integer',
        is_pk: false,
        is_nullable: false,
        is_auto_increment: false,
    },
    {
        name: 'display_code',
        data_type: 'text',
        is_pk: false,
        is_nullable: true,
        is_auto_increment: false,
        is_generated: true,
    },
];

const SAMPLE_FKS: ForeignKey[] = [
    {
        name: 'fk_users_org',
        column_name: 'org_id',
        ref_table: 'organizations',
        ref_column: 'id',
    },
];

describe('testRowGenerator', () => {
    it('parses enum and set literal values including escaped quotes', () => {
        expect(parseEnumValues("enum('active','it''s_paused','closed')")).toEqual([
            'active',
            "it's_paused",
            'closed',
        ]);
        expect(parseEnumValues('varchar(255)')).toEqual([]);
    });

    it('splits Enum input on commas outside JSON objects and arrays', () => {
        expect(splitEnumDraft(' a, b,,c ')).toEqual(['a', 'b', 'c']);
        expect(splitEnumDraft('{"a":1,"b":2}, [1,[2,3]], x')).toEqual([
            '{"a":1,"b":2}',
            '[1,[2,3]]',
            'x',
        ]);
        expect(splitEnumDraft('{"k":"},{"}, "plain, text"')).toEqual([
            '{"k":"},{"}',
            '"plain',
            'text"',
        ]);
        expect(splitEnumDraft('{"k":"a\\"b,c"}')).toEqual(['{"k":"a\\"b,c"}']);
    });

    it('splits plain values that hold an unclosed bracket', () => {
        expect(splitEnumDraft('a[, b')).toEqual(['a[', 'b']);
        expect(splitEnumDraft('[a, b')).toEqual(['[a', 'b']);
        expect(splitEnumDraft('{x, y}, z')).toEqual(['{x', 'y}', 'z']);
    });

    it('parses a long JSON array once instead of once per comma', () => {
        const array = `[${Array.from({length: 1000}, (_, i) => i).join(',')}]`;
        const parse = vi.spyOn(JSON, 'parse');
        expect(splitEnumDraft(`${array}, x`)).toEqual([array, 'x']);
        expect(parse).toHaveBeenCalledTimes(1);
        parse.mockRestore();
    });

    it('reads the rest as plain text after an unclosed bracket', () => {
        expect(splitEnumDraft('[a, {"k":1,"j":2}')).toEqual(['[a', '{"k":1', '"j":2}']);
        expect(splitEnumDraft('[a,'.repeat(1000))).toHaveLength(1000);
    });

    it('reads values inside a closed bracket that is not JSON as plain text, parsing it once', () => {
        expect(splitEnumDraft('[a, {"k":1,"j":2}], {"k":1,"j":2}')).toEqual([
            '[a',
            '{"k":1',
            '"j":2}]',
            '{"k":1,"j":2}',
        ]);
        const parse = vi.spyOn(JSON, 'parse');
        const values = splitEnumDraft('[a,'.repeat(1000) + ']'.repeat(1000));
        expect(values).toEqual([...Array(1000).fill('[a'), ']'.repeat(1000)]);
        expect(parse).toHaveBeenCalledTimes(1);
        parse.mockRestore();
    });

    it('suggests generators from schema types, column names and foreign keys, skipping identity/generated', () => {
        const configs = SAMPLE_COLUMNS.map((col) =>
            suggestColumnGenerator(col, SAMPLE_FKS, {org_id: [10, 20, 30]}),
        );
        const byName = Object.fromEntries(configs.map((c) => [c.columnName, c]));

        expect(byName.id.kind).toBe('skip');
        expect(byName.display_code.kind).toBe('skip');
        expect(byName.email.kind).toBe('email');
        expect(byName.full_name.kind).toBe('name');
        expect(byName.age.kind).toBe('integer');
        expect(byName.status.kind).toBe('enum');
        expect(byName.status.enumValues).toEqual(['active', 'pending', 'disabled']);
        expect(byName.is_verified.kind).toBe('boolean');
        expect(byName.org_id.kind).toBe('foreignKey');
        expect(byName.org_id.foreignKey?.values).toEqual([10, 20, 30]);
    });

    it('keeps suggested number ranges inside small integer and decimal columns', () => {
        const suggest = (column: Partial<TableColumn>) =>
            suggestColumnGenerator({
                name: 'n',
                data_type: 'int',
                is_pk: false,
                is_nullable: false,
                is_auto_increment: false,
                ...column,
            });

        expect(suggest({data_type: 'tinyint', full_type: 'tinyint(4)'}).intMax).toBe(127);
        expect(suggest({data_type: 'tinyint', full_type: 'tinyint(3) unsigned'}).intMax).toBe(255);
        expect(suggest({data_type: 'int', full_type: 'int(11)'}).intMax).toBe(10000);

        const rating = suggest({data_type: 'decimal', numeric_precision: 3, numeric_scale: 2});
        expect(rating.floatMax).toBe(9.99);
        expect(
            suggest({data_type: 'decimal', numeric_precision: 5, numeric_scale: 2}).floatMax,
        ).toBe(999.99);
        expect(
            suggest({data_type: 'decimal', numeric_precision: 10, numeric_scale: 2}).floatMax,
        ).toBe(1000);
        expect(suggest({data_type: 'double'}).floatMax).toBe(1000);

        const status = suggest({data_type: 'tinyint', full_type: 'tinyint(4)'});
        const rows = generateTestRows({
            columns: [
                {...status, columnName: 'status'},
                {...rating, columnName: 'rating'},
            ],
            rowCount: 200,
            seed: 'ranges',
        });
        for (const row of rows) {
            expect(row.status).toBeLessThanOrEqual(127);
            expect(row.rating).toBeLessThanOrEqual(9.99);
        }
    });

    it('generates reproducible rows with a seed and samples foreign key values only from parent values', () => {
        const configs = SAMPLE_COLUMNS.map((col) =>
            suggestColumnGenerator(col, SAMPLE_FKS, {org_id: [101, 202]}),
        );

        const run1 = generateTestRows({columns: configs, rowCount: 15, seed: 'seed-42'});
        const run2 = generateTestRows({columns: configs, rowCount: 15, seed: 'seed-42'});

        expect(run1).toEqual(run2);
        expect(run1).toHaveLength(15);

        for (const row of run1) {
            expect('id' in row).toBe(false);
            expect('display_code' in row).toBe(false);
            expect(String(row.email)).toContain('@example.com');
            expect([101, 202]).toContain(row.org_id);
            expect(['active', 'pending', 'disabled']).toContain(row.status);
        }
    });

    describe('time and year columns', () => {
        const column = (data_type: string, full_type?: string): TableColumn => ({
            name: 'c',
            data_type,
            full_type,
            is_pk: false,
            is_nullable: false,
            is_auto_increment: false,
        });
        const kindOf = (data_type: string, full_type?: string) =>
            suggestColumnGenerator(column(data_type, full_type)).kind;

        it('suggests a time generator for TIME and INTERVAL columns', () => {
            expect(kindOf('time')).toBe('time');
            expect(kindOf('time', 'time(3)')).toBe('time');
            expect(kindOf('time without time zone', 'time(3) without time zone')).toBe('time');
            expect(kindOf('time with time zone')).toBe('time');
            expect(kindOf('timetz')).toBe('time');
            expect(kindOf('interval', 'interval hour to minute')).toBe('time');
            expect(kindOf('timestamp with time zone')).toBe('datetime');
            expect(kindOf('int', 'int(11)')).toBe('integer');
        });

        it('suggests a year generator for MySQL YEAR columns', () => {
            expect(kindOf('year', 'year(4)')).toBe('year');
        });

        it('generates HH:MM:SS times and years inside the date range', () => {
            const time = suggestColumnGenerator(column('time'));
            const year = {...suggestColumnGenerator(column('year')), columnName: 'y'};
            const rows = generateTestRows({columns: [time, year], rowCount: 200, seed: 7});

            for (const row of rows) {
                expect(row.c).toMatch(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/);
                expect(Number.isInteger(row.y)).toBe(true);
                expect(row.y).toBeGreaterThanOrEqual(2020);
                expect(row.y).toBeLessThanOrEqual(2026);
            }

            const narrowed = {...year, dateMin: '1999-01-01', dateMax: '1999-12-31'};
            const narrowedRows = generateTestRows({columns: [narrowed], rowCount: 20, seed: 7});
            expect(new Set(narrowedRows.map((row) => row.y))).toEqual(new Set([1999]));
        });

        it('generates year-month values for PostgreSQL year/month intervals', () => {
            const valuesFor = (fullType: string) =>
                generateTestRows({
                    columns: [suggestColumnGenerator(column('interval', fullType))],
                    rowCount: 50,
                    seed: 5,
                }).map((row) => row.c);

            for (const fullType of ['interval year to month', 'interval month', 'interval year']) {
                for (const value of valuesFor(fullType)) {
                    expect(value).toMatch(/^\d+ years ([1-9]|1[01]) months$/);
                }
            }
            for (const fullType of ['interval', 'interval day to second', 'interval(3)']) {
                for (const value of valuesFor(fullType)) {
                    expect(value).toMatch(/^\d\d:\d\d:\d\d$/);
                }
            }
        });

        it('keeps years inside the MySQL YEAR range 1901-2155', () => {
            const year = suggestColumnGenerator(column('year'));
            const yearsFor = (dateMin: string, dateMax: string) =>
                new Set(
                    generateTestRows({
                        columns: [{...year, dateMin, dateMax}],
                        rowCount: 50,
                        seed: 3,
                    }).map((row) => row.c),
                );

            expect(yearsFor('1800-01-01', '1850-12-31')).toEqual(new Set([1901]));
            expect(yearsFor('2200-01-01', '2300-12-31')).toEqual(new Set([2155]));
            expect(yearsFor('0001-01-01', '0069-12-31')).toEqual(new Set([1901]));
            for (const y of yearsFor('1890-01-01', '1905-12-31')) {
                expect(y).toBeGreaterThanOrEqual(1901);
                expect(y).toBeLessThanOrEqual(1905);
            }
        });

        it('writes times as strings and years as numbers in the INSERT', () => {
            const [statement] = buildBatchInsertStatements({
                tableName: 'shifts',
                columns: [
                    suggestColumnGenerator(column('time')),
                    {...suggestColumnGenerator(column('year')), columnName: 'y'},
                ],
                rows: [{c: '07:05:09', y: 2023}],
                driver: 'mysql',
            });

            expect(statement).toBe("INSERT INTO `shifts` (`c`, `y`) VALUES ('07:05:09', 2023)");
        });
    });

    it('builds dialect-specific batched INSERT statements and handles custom plugin capabilities', () => {
        const configs = SAMPLE_COLUMNS.map((col) =>
            suggestColumnGenerator(col, SAMPLE_FKS, {org_id: [7]}),
        );
        const rows = generateTestRows({columns: configs, rowCount: 3, seed: 'sqldialect'});

        const pgSql = buildBatchInsertStatements({
            tableName: 'users',
            schema: 'public',
            columns: configs,
            rows,
            driver: 'postgres',
            batchSize: 2,
        });
        expect(pgSql).toHaveLength(2);
        expect(pgSql[0]).toMatch(/^INSERT INTO "public"\."users" \(/);

        const customPlugin: DriverCapabilities = {
            schemas: true,
            views: true,
            routines: false,
            file_based: false,
            folder_based: false,
            identifier_quote: '`',
            alter_primary_key: true,
            sql_dialect: 'generic',
            sql_syntax: {
                extends: 'generic',
                string_escape: 'backslash',
                boolean_literals: 'numeric',
            },
        };
        const pluginSql = buildBatchInsertStatements({
            tableName: 'users',
            schema: 'analytics',
            columns: configs,
            rows: rows.slice(0, 1),
            driver: customPlugin,
        });
        expect(pluginSql[0]).toContain('INSERT INTO `analytics`.`users`');
        expect(pluginSql[0]).toMatch(/, (0|1), 7\)$/);

        const oracleSql = buildBatchInsertStatements({
            tableName: 'users',
            columns: configs,
            rows: rows.slice(0, 2),
            driver: 'oracle',
        });
        expect(oracleSql[0]).toMatch(/^INSERT ALL INTO "users".*SELECT 1 FROM DUAL$/);

        expect(transactionStatementsForDriver('mssql').begin).toBe('BEGIN TRANSACTION');
        expect(transactionStatementsForDriver('mysql').begin).toBe('START TRANSACTION');
        expect(transactionStatementsForDriver('oracle').begin).toBeNull();
    });

    describe('unique keys', () => {
        const column = (name: string, data_type: string, is_pk = false): TableColumn => ({
            name,
            data_type,
            is_pk,
            is_nullable: false,
            is_auto_increment: false,
        });
        const index = (name: string, column_name: string, extra: Partial<Index> = {}): Index => ({
            name,
            column_name,
            is_unique: true,
            is_primary: false,
            ...extra,
        });
        const configsFor = (columns: TableColumn[]) =>
            columns.map((col) => suggestColumnGenerator(col));
        const distinctKeys = (rows: Record<string, unknown>[], columns: string[]) =>
            new Set(rows.map((row) => JSON.stringify(columns.map((name) => row[name])))).size;
        const repeatedColumns = (run: () => unknown) => {
            try {
                run();
            } catch (err) {
                if (err instanceof RepeatedUniqueKeyError) return err.columns;
                throw err;
            }
            return null;
        };

        it('finds the primary key and unique indexes, with their prefixes', () => {
            const columns = [
                column('a', 'int', true),
                column('b', 'int', true),
                column('c', 'text'),
            ];
            const indexes = [
                index('PRIMARY', 'a', {is_primary: true}),
                index('PRIMARY', 'b', {is_primary: true}),
                index('uq_c', 'c', {prefix_length: 10}),
                index('ix_c', 'c', {is_unique: false}),
                index('uq_lower_c', 'lower(c)', {is_expression: true}),
                index('uq_active_c', 'c', {is_partial: true}),
            ];
            expect(findUniqueKeys(columns, indexes)).toEqual([
                [{column: 'a'}, {column: 'b'}],
                [{column: 'c', prefixLength: 10}],
            ]);
            // Without index metadata, the primary key comes from the columns.
            expect(findUniqueKeys(columns, [])).toEqual([[{column: 'a'}, {column: 'b'}]]);
        });

        it('never repeats a single or multi-column key', () => {
            const configs = configsFor([
                column('code', 'int'),
                column('email', 'varchar'),
                column('a', 'int'),
                column('b', 'int'),
            ]).map((config) => ({...config, intMax: config.columnName === 'code' ? 10000 : 60}));
            const keys = [[{column: 'code'}], [{column: 'email'}], [{column: 'a'}, {column: 'b'}]];
            const rows = generateTestRows({
                columns: configs,
                rowCount: 2000,
                seed: 1,
                uniqueKeys: keys,
            });

            expect(distinctKeys(rows, ['code'])).toBe(2000);
            expect(distinctKeys(rows, ['email'])).toBe(2000);
            expect(distinctKeys(rows, ['a', 'b'])).toBe(2000);
            expect(distinctKeys(rows, ['a'])).toBeLessThan(2000);
        });

        it('compares only the indexed prefix of a string value', () => {
            const configs = configsFor([column('email', 'varchar')]);
            const rows = generateTestRows({
                columns: configs,
                rowCount: 50,
                seed: 'prefix',
                uniqueKeys: [[{column: 'email', prefixLength: 10}]],
            });
            const prefixes = rows.map((row) => String(row.email).slice(0, 10));
            expect(new Set(prefixes).size).toBe(50);
        });

        it('counts a prefix in characters, as MySQL does', () => {
            const emoji = {
                ...suggestColumnGenerator(column('code', 'varchar')),
                kind: 'enum' as const,
                enumValues: ['\u{1F600}x', '\u{1F601}x'],
            };
            const rows = generateTestRows({
                columns: [emoji],
                rowCount: 2,
                seed: 'emoji',
                uniqueKeys: [[{column: 'code', prefixLength: 1}]],
            });
            expect(new Set(rows.map((row) => row.code)).size).toBe(2);
        });

        it('lets NULLs repeat and ignores keys over skipped columns', () => {
            const nullable = {
                ...suggestColumnGenerator({...column('email', 'varchar'), is_nullable: true}),
                nullRatio: 50,
            };
            const auto = suggestColumnGenerator({
                ...column('id', 'int', true),
                is_auto_increment: true,
            });
            const flag = suggestColumnGenerator(column('active', 'boolean'));
            const rows = generateTestRows({
                columns: [auto, nullable, flag],
                rowCount: 60,
                seed: 'nulls',
                uniqueKeys: [[{column: 'email'}], [{column: 'id'}, {column: 'active'}]],
            });

            expect(rows.filter((row) => row.email === null).length).toBeGreaterThan(1);
            expect(
                distinctKeys(
                    rows.filter((row) => row.email !== null),
                    ['email'],
                ),
            ).toBe(rows.filter((row) => row.email !== null).length);
        });

        it('keeps the other key columns distinct when a skipped column gets one default', () => {
            const [a] = configsFor([column('a', 'int')]).map((config) => ({...config, intMax: 5}));
            const skipped = (col: TableColumn) => ({
                ...suggestColumnGenerator(col),
                kind: 'skip' as const,
            });
            const withDefault = skipped({
                ...column('c', 'varchar'),
                is_nullable: true,
                default_sql: "'x'",
            });
            const nullDefault = skipped({
                ...column('d', 'varchar'),
                is_nullable: true,
                default_sql: 'NULL',
            });
            const generate = (b: ColumnGeneratorConfig) => () =>
                generateTestRows({
                    columns: [a, b],
                    rowCount: 6,
                    uniqueKeys: [[{column: 'a'}, {column: b.columnName}]],
                });

            // MySQL rejects `INSERT INTO t (a) VALUES (1), (1)` for UNIQUE(a, b) when b defaults to 'x'.
            expect(repeatedColumns(generate(withDefault))).toEqual(['a', 'c']);
            // A NULL default may repeat, so `a` may too.
            expect(repeatedColumns(generate(nullDefault))).toBeNull();
        });

        it('counts a skipped column as one value only when its default is a literal', () => {
            const [a] = configsFor([column('a', 'int')]).map((config) => ({
                ...config,
                intMin: 1,
                intMax: 1,
            }));
            const skipped = (default_sql?: string, is_nullable = true) => ({
                ...suggestColumnGenerator({...column('b', 'int'), is_nullable, default_sql}),
                kind: 'skip' as const,
            });
            const generate = (b: ColumnGeneratorConfig) => () =>
                generateTestRows({
                    columns: [a, b],
                    rowCount: 2,
                    uniqueKeys: [[{column: 'a'}, {column: 'b'}]],
                });

            // A quoted string or a number, maybe in SQLite's parentheses, is the same in every row.
            // SQLite and PostgreSQL read `'x\'` as the string `x\`.
            for (const defaultSql of ["'x'", "'it''s'", "'x\\'", "'0'", '0', '(-7)', '1.5e3']) {
                expect(repeatedColumns(generate(skipped(defaultSql)))).toEqual(['a', 'b']);
            }
            // Anything else may differ per row or be NULL, so the database decides.
            for (const defaultSql of [
                '(random())',
                'gen_random_uuid()',
                '(uuid())',
                'CURRENT_TIMESTAMP',
                "'x'::text",
                // A backslash escape is not read: `'a\' || NULL` would look like one string.
                "'it\\'s'",
                "('a\\' || NULL --'\n)",
                'TRUE',
                '0x1F',
                '(NULL)',
            ]) {
                expect(repeatedColumns(generate(skipped(defaultSql)))).toBeNull();
            }
            // NOT NULL without a reported default, or no default at all.
            expect(repeatedColumns(generate(skipped(undefined, false)))).toBeNull();
            expect(repeatedColumns(generate(skipped(undefined)))).toBeNull();
        });

        it('inserts several rows when a skipped uuid primary key has a function default', () => {
            const [name] = configsFor([column('name', 'varchar')]);
            for (const default_sql of ['gen_random_uuid()', '(uuid())']) {
                const id = {
                    ...suggestColumnGenerator({...column('id', 'uuid', true), default_sql}),
                    kind: 'skip' as const,
                };
                const rows = generateTestRows({
                    columns: [id, name],
                    rowCount: 10,
                    uniqueKeys: [[{column: 'id'}]],
                });
                expect(rows).toHaveLength(10);
                expect(rows.every((row) => !('id' in row))).toBe(true);
            }
        });

        it('leaves a skipped auto-increment or nullable key column to the database', () => {
            const [name] = configsFor([column('name', 'varchar')]);
            const skipped = (col: TableColumn) => ({
                ...suggestColumnGenerator(col),
                kind: 'skip' as const,
            });
            const generate = (id: ColumnGeneratorConfig) => () =>
                generateTestRows({
                    columns: [id, name],
                    rowCount: 2,
                    uniqueKeys: [[{column: 'id'}]],
                });

            const auto = skipped({
                ...column('id', 'int', true),
                is_auto_increment: true,
                default_sql: '0',
            });
            expect(repeatedColumns(generate(auto))).toBeNull();
            // SQLite reports `id INTEGER PRIMARY KEY` as nullable and assigns the rowid.
            const rowid = skipped({...column('id', 'INTEGER', true), is_nullable: true});
            expect(repeatedColumns(generate(rowid))).toBeNull();
            // `id TEXT PRIMARY KEY DEFAULT 'x'` gets 'x' in every row, so the second row repeats it.
            const textKey = skipped({...column('id', 'TEXT', true), default_sql: "'x'"});
            expect(repeatedColumns(generate(textKey))).toEqual(['id']);
        });

        it('allows one row when every column of a key is skipped with a default', () => {
            const skipped = {
                ...suggestColumnGenerator({...column('code', 'varchar'), default_sql: "'x'"}),
                kind: 'skip' as const,
            };
            const [name] = configsFor([column('name', 'varchar')]);
            const generate = (rowCount: number) => () =>
                generateTestRows({
                    columns: [skipped, name],
                    rowCount,
                    uniqueKeys: [[{column: 'code'}]],
                });

            expect(repeatedColumns(generate(1))).toBeNull();
            // Every row gets code = 'x', which the database rejects from the second row.
            expect(repeatedColumns(generate(2))).toEqual(['code']);
        });

        it('names the key columns when the values run out', () => {
            const [flag] = configsFor([column('active', 'boolean')]);
            const [a, b] = configsFor([column('a', 'int'), column('b', 'int')]).map((config) => ({
                ...config,
                intMax: 3,
            }));
            const [name] = configsFor([column('username', 'varchar')]).map((config) => ({
                ...config,
                kind: 'name' as const,
            }));

            expect(
                repeatedColumns(() =>
                    generateTestRows({
                        columns: [flag],
                        rowCount: 5,
                        uniqueKeys: [[{column: 'active'}]],
                    }),
                ),
            ).toEqual(['active']);
            expect(
                repeatedColumns(() =>
                    generateTestRows({
                        columns: [a, b],
                        rowCount: 10,
                        uniqueKeys: [[{column: 'a'}, {column: 'b'}]],
                    }),
                ),
            ).toEqual(['a', 'b']);
            expect(
                repeatedColumns(() =>
                    generateTestRows({
                        columns: [name],
                        rowCount: 150,
                        uniqueKeys: [[{column: 'username'}]],
                    }),
                ),
            ).toEqual(['username']);
        });
    });

    describe('SQLite rowid column', () => {
        const column = (name: string, data_type: string, extra: Partial<TableColumn> = {}) => ({
            name,
            data_type,
            is_pk: false,
            is_nullable: true,
            is_auto_increment: false,
            ...extra,
        });
        // SQLite lists this index for a DESC key and for a WITHOUT ROWID table.
        const pkIndex: Index = {
            name: 'sqlite_autoindex_items_1',
            column_name: 'id',
            is_unique: true,
            is_primary: true,
        };
        const kinds = (
            columns: TableColumn[],
            driver: DriverRef,
            indexes: Index[] | null = [],
            foreignKeys: ForeignKey[] = [],
        ) =>
            markSqliteRowidColumn(columns, indexes, foreignKeys, driver).map(
                (col) => suggestColumnGenerator(col, foreignKeys).kind,
            );
        const sku = column('sku', 'TEXT');

        it('leaves a lone INTEGER PRIMARY KEY to SQLite, NOT NULL or not', () => {
            const columns = [column('id', 'INTEGER', {is_pk: true}), sku];
            expect(kinds(columns, 'sqlite')).toEqual(['skip', 'text']);
            expect(kinds([column('id', 'integer', {is_pk: true}), sku], 'sqlite')).toEqual([
                'skip',
                'text',
            ]);
            const notNull = column('id', 'INTEGER', {is_pk: true, is_nullable: false});
            expect(kinds([notNull, sku], 'sqlite')).toEqual(['skip', 'text']);
        });

        it('keeps generating keys SQLite does not fill in', () => {
            const id = column('id', 'INTEGER', {is_pk: true});
            const notRowid: Array<[TableColumn[], Index[] | null]> = [
                [[column('id', 'INT', {is_pk: true}), sku], []],
                [[id, sku], [pkIndex]],
                [
                    [column('a', 'INTEGER', {is_pk: true}), column('b', 'INTEGER', {is_pk: true})],
                    [],
                ],
                // The indexes failed to load: a WITHOUT ROWID table cannot be ruled out.
                [[id, sku], null],
            ];
            for (const [columns, indexes] of notRowid) {
                expect(kinds(columns, 'sqlite', indexes)[0]).toBe('integer');
            }
            expect(kinds([column('id', 'integer', {is_pk: true}), sku], 'postgres')).toEqual([
                'integer',
                'text',
            ]);
        });

        it('reads the SQL dialect a plugin declares', () => {
            const plugin = (
                sql_dialect: DriverCapabilities['sql_dialect'],
            ): DriverCapabilities => ({
                schemas: false,
                views: true,
                routines: false,
                file_based: true,
                folder_based: false,
                identifier_quote: '"',
                alter_primary_key: false,
                sql_dialect,
            });
            const columns = [column('id', 'INTEGER', {is_pk: true}), sku];
            expect(kinds(columns, plugin('sqlite'))).toEqual(['skip', 'text']);
            expect(kinds(columns, plugin('generic'))).toEqual(['integer', 'text']);
        });

        it('generates the rowid again once every other column is skipped', () => {
            const configs = markSqliteRowidColumn(
                [column('id', 'INTEGER', {is_pk: true}), sku],
                [],
                [],
                'sqlite',
            ).map((col) => suggestColumnGenerator(col));
            const skipSku = configs.map((cfg) =>
                cfg.columnName === 'sku' ? {...cfg, kind: 'skip' as const} : cfg,
            );
            const kindsOf = (list: ColumnGeneratorConfig[]) => list.map((cfg) => cfg.kind);
            const idRowid = {name: 'id', nullable: true};

            expect(kindsOf(keepRowidInserted(configs, idRowid))).toEqual(['skip', 'text']);
            // An INSERT needs one column, so the rowid takes values again.
            expect(kindsOf(keepRowidInserted(skipSku, idRowid))).toEqual(['integer', 'skip']);
            expect(kindsOf(keepRowidInserted(skipSku, null))).toEqual(['skip', 'skip']);
            // Inserting sku again leaves the rowid to SQLite again.
            const insertSku = keepRowidInserted(skipSku, idRowid).map((cfg) =>
                cfg.columnName === 'sku' ? {...cfg, kind: 'text' as const} : cfg,
            );
            const skipped = keepRowidInserted(insertSku, idRowid);
            expect(kindsOf(skipped)).toEqual(['skip', 'text']);
            // Integer range picked later by the user gives values, not only NULLs.
            expect(skipped[0].nullRatio).toBe(0);
        });

        it('gives a NOT NULL rowid back its nullability when it goes back to Skip', () => {
            const id = column('id', 'INTEGER', {is_pk: true, is_nullable: false});
            const rowid = {name: 'id', nullable: false};
            const configs = markSqliteRowidColumn([id, sku], [], [], 'sqlite').map((col) =>
                suggestColumnGenerator(col),
            );
            const skipSku = configs.map((cfg) =>
                cfg.columnName === 'sku' ? {...cfg, kind: 'skip' as const} : cfg,
            );
            const onlyNulls = keepRowidInserted(skipSku, rowid);
            expect(onlyNulls[0]).toMatchObject({nullable: true, nullRatio: 100});
            const insertSku = onlyNulls.map((cfg) =>
                cfg.columnName === 'sku' ? {...cfg, kind: 'text' as const} : cfg,
            );
            expect(keepRowidInserted(insertSku, rowid)[0]).toMatchObject({
                kind: 'skip',
                nullable: false,
                nullRatio: 0,
            });
        });

        it('keeps a rowid whose column name is empty', () => {
            const marked = markSqliteRowidColumn(
                [column('', 'INTEGER', {is_pk: true})],
                [],
                [],
                'sqlite',
            );
            const configs = keepRowidInserted(
                marked.map((col) => suggestColumnGenerator(col)),
                {name: '', nullable: true},
            );
            expect(configs[0]).toMatchObject({kind: 'integer', nullRatio: 100});
        });

        it('inserts only NULL rowids when nothing else is inserted, so SQLite numbers them', () => {
            const id = column('id', 'INTEGER', {is_pk: true, is_nullable: false});
            const total = column('total', 'INTEGER', {is_generated: true});
            // sku skipped by the user, a generated column, and the rowid alone.
            for (const columns of [[id, sku], [id, total], [id]]) {
                const marked = markSqliteRowidColumn(columns, [], [], 'sqlite');
                const configs = keepRowidInserted(
                    marked.map((col) => ({
                        ...suggestColumnGenerator(col),
                        ...(col.name === 'sku' ? {kind: 'skip' as const} : {}),
                    })),
                    {name: 'id', nullable: false},
                );
                expect(configs[0]).toMatchObject({kind: 'integer', nullable: true, nullRatio: 100});
                for (let seed = 1; seed <= 20; seed += 1) {
                    const rows = generateTestRows({
                        columns: configs,
                        rowCount: 100,
                        seed,
                        uniqueKeys: findUniqueKeys(marked, []),
                    });
                    // A generated id could equal the max + 1 that SQLite gives a NULL, or an existing id.
                    expect(rows.every((row) => row.id === null)).toBe(true);
                }
            }
        });

        it('inserts several rows when the rowid is NOT NULL or has a default', () => {
            // SQLite numbers the rowid in each of these forms and ignores the default.
            const rowids = [
                column('id', 'INTEGER', {is_pk: true, is_nullable: false}),
                column('id', 'INTEGER', {is_pk: true, default_sql: '0'}),
                // `id INTEGER PRIMARY KEY AUTOINCREMENT DEFAULT 1`
                column('id', 'INTEGER', {is_pk: true, default_sql: '1'}),
            ];
            for (const rowid of rowids) {
                const columns = markSqliteRowidColumn([rowid, sku], [], [], 'sqlite');
                const rows = generateTestRows({
                    columns: columns.map((col) => suggestColumnGenerator(col)),
                    rowCount: 2,
                    uniqueKeys: findUniqueKeys(columns, []),
                });
                expect(rows).toHaveLength(2);
                expect(rows.every((row) => !('id' in row))).toBe(true);
            }
        });

        it('samples a rowid that references a parent from the parent table', () => {
            const parentFk: ForeignKey = {
                name: 'fk_parent',
                column_name: 'id',
                ref_table: 'parent',
                ref_column: 'id',
            };
            const columns = [column('id', 'INTEGER', {is_pk: true}), sku];
            expect(kinds(columns, 'sqlite', [], [parentFk])).toEqual(['foreignKey', 'text']);
        });
    });

    it('builds dialect-aware FK sampling queries', () => {
        expect(buildForeignKeySampleQuery(SAMPLE_FKS[0], 'postgres', 'public', 'public', 50)).toBe(
            'SELECT DISTINCT "id" FROM "public"."organizations" WHERE "id" IS NOT NULL LIMIT 50',
        );
        expect(buildForeignKeySampleQuery(SAMPLE_FKS[0], 'mssql', undefined, undefined, 25)).toBe(
            'SELECT DISTINCT TOP 25 "id" FROM "organizations" WHERE "id" IS NOT NULL',
        );
    });

    it('samples composite foreign keys as complete parent tuples and always excludes generated columns', () => {
        const compositeFks: ForeignKey[] = [
            {
                name: 'fk_tenant_user',
                column_name: 'tenant_id',
                ref_table: 'tenant_users',
                ref_column: 'tenant_id',
                seq_in_fk: 1,
            },
            {
                name: 'fk_tenant_user',
                column_name: 'user_id',
                ref_table: 'tenant_users',
                ref_column: 'user_id',
                seq_in_fk: 2,
            },
        ];
        const groups = groupForeignKeys(compositeFks);
        expect(groups).toHaveLength(1);
        expect(
            buildForeignKeyGroupSampleQuery(groups[0].columns, 'postgres', 'public', 'public', 50),
        ).toBe(
            'SELECT DISTINCT "tenant_id", "user_id" FROM "public"."tenant_users" WHERE "tenant_id" IS NOT NULL AND "user_id" IS NOT NULL LIMIT 50',
        );

        const cols: TableColumn[] = [
            {
                name: 'tenant_id',
                data_type: 'integer',
                is_pk: false,
                is_nullable: false,
                is_auto_increment: false,
            },
            {
                name: 'user_id',
                data_type: 'integer',
                is_pk: false,
                is_nullable: false,
                is_auto_increment: false,
            },
            {
                name: 'computed',
                data_type: 'text',
                is_pk: false,
                is_nullable: true,
                is_auto_increment: false,
                is_generated: true,
            },
        ];
        const fkTuples = {
            [groups[0].groupKey]: [
                {tenant_id: 1, user_id: 10},
                {tenant_id: 2, user_id: 20},
            ],
        };
        const configs = cols.map((col) => suggestColumnGenerator(col, compositeFks, {}, fkTuples));
        const forcedConfigs = configs.map((cfg) =>
            cfg.isGenerated ? {...cfg, kind: 'text' as const} : cfg,
        );
        const rows = generateTestRows({columns: forcedConfigs, rowCount: 25, seed: 'composite'});
        for (const row of rows) {
            expect('computed' in row).toBe(false);
            expect([
                [1, 10],
                [2, 20],
            ]).toContainEqual([row.tenant_id, row.user_id]);
        }
    });
});

describe('testRowGenerator JSON columns', () => {
    const jsonColumn = (name: string, data_type: string, is_nullable = false): TableColumn => ({
        name,
        data_type,
        is_pk: false,
        is_nullable,
        is_auto_increment: false,
    });
    const KINDS = [
        'integer',
        'float',
        'text',
        'email',
        'name',
        'uuid',
        'date',
        'datetime',
        'boolean',
        'enum',
    ] as const;

    it.each(['json', 'jsonb', 'JSON'])(
        'writes every generator as JSON text into a %s column',
        (type) => {
            const base = suggestColumnGenerator(jsonColumn('attrs', type));
            for (const kind of KINDS) {
                const rows = generateTestRows({
                    columns: [{...base, kind, enumValues: ['red', 'green']}],
                    rowCount: 10,
                    seed: kind,
                });
                for (const row of rows) {
                    expect(typeof row.attrs).toBe('string');
                    expect(() => JSON.parse(String(row.attrs))).not.toThrow();
                }
            }
        },
    );

    it('encodes JSON columns whose names suggest a name, email or uuid', () => {
        const configs = ['name', 'email', 'owner_uuid'].map((name) =>
            suggestColumnGenerator(jsonColumn(name, 'json')),
        );
        expect(configs.map((c) => c.kind)).toEqual(['name', 'email', 'uuid']);

        const [row] = generateTestRows({columns: configs, rowCount: 1, seed: 'names'});
        for (const config of configs) {
            expect(typeof JSON.parse(String(row[config.columnName]))).toBe('string');
        }
    });

    it('keeps numbers and booleans as JSON scalars and custom values that are already JSON', () => {
        const base = suggestColumnGenerator(jsonColumn('attrs', 'jsonb'));
        const [intRow] = generateTestRows({
            columns: [{...base, kind: 'integer', intMin: 7, intMax: 7}],
            rowCount: 1,
        });
        const [boolRow] = generateTestRows({columns: [{...base, kind: 'boolean'}], rowCount: 1});
        const [enumRow] = generateTestRows({
            columns: [{...base, kind: 'enum', enumValues: ['{"a":1}']}],
            rowCount: 1,
        });
        const [wordRow] = generateTestRows({
            columns: [{...base, kind: 'enum', enumValues: ['red']}],
            rowCount: 1,
        });
        expect(intRow.attrs).toBe('7');
        expect(['true', 'false']).toContain(boolRow.attrs);
        expect(enumRow.attrs).toBe('{"a":1}');
        expect(wordRow.attrs).toBe('"red"');

        const [statement] = buildBatchInsertStatements({
            tableName: 't',
            columns: [base],
            rows: [intRow],
            driver: 'postgres',
        });
        expect(statement).toBe(`INSERT INTO "t" ("attrs") VALUES ('7')`);
    });

    it('still writes NULL into a nullable JSON column', () => {
        const config = {
            ...suggestColumnGenerator(jsonColumn('attrs', 'json', true)),
            nullRatio: 100,
        };
        const rows = generateTestRows({columns: [config], rowCount: 5, seed: 'nulls'});
        expect(rows.every((row) => row.attrs === null)).toBe(true);
    });
});
