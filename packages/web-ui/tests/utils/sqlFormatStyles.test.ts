import {describe, expect, it} from 'vitest';
import type {DriverCapabilities} from '@/types/plugins';
import {
    applyPostFormatActions,
    DEFAULT_SQL_FORMAT_POST_ACTIONS,
    expandSelectStar,
    exportSqlFormatStyleJson,
    extractCteNamesAtOffset,
    extractSimpleFromTableNames,
    findMissingSemicolons,
    formatSqlWithStyle,
    importSqlFormatStyleJson,
    insertMissingSemicolons,
    qualifySelectIdentifiers,
    resolveSqlFormatOptions,
    resolveSqlFormatPreset,
    shouldInsertSemicolonsForSelection,
    SQL_FORMAT_PREVIEW_SAMPLE,
    SQL_FORMAT_STYLE_SCHEMA_VERSION,
} from '@/utils/sqlFormatStyles';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';

const BASE_CAPABILITIES: DriverCapabilities = {
    schemas: true,
    views: true,
    routines: true,
    file_based: false,
    folder_based: false,
    identifier_quote: '"',
    alter_primary_key: false,
};

describe('sqlFormatStyles', () => {
    describe('resolveSqlFormatPreset', () => {
        it('returns distinct sql-formatter options for each named preset', () => {
            const def = resolveSqlFormatPreset('tabularis-default');
            const compact = resolveSqlFormatPreset('compact');
            const verbose = resolveSqlFormatPreset('verbose');

            expect(def).toEqual({
                keywordCase: 'upper',
                functionCase: 'preserve',
                indentStyle: 'standard',
                tabWidth: 2,
                useTabs: false,
                linesBetweenQueries: 1,
                denseOperators: false,
            });
            expect(compact).toEqual({
                keywordCase: 'lower',
                functionCase: 'lower',
                indentStyle: 'standard',
                tabWidth: 2,
                useTabs: false,
                linesBetweenQueries: 0,
                denseOperators: true,
            });
            expect(verbose).toEqual({
                keywordCase: 'upper',
                functionCase: 'upper',
                indentStyle: 'tabularLeft',
                tabWidth: 4,
                useTabs: false,
                linesBetweenQueries: 2,
                denseOperators: false,
            });
        });

        it('returns a fresh copy so callers cannot mutate presets', () => {
            const first = resolveSqlFormatPreset('compact');
            first.denseOperators = false;
            expect(resolveSqlFormatPreset('compact').denseOperators).toBe(true);
        });
    });

    describe('resolveSqlFormatOptions', () => {
        it('merges overrides on top of the selected preset', () => {
            const resolved = resolveSqlFormatOptions('compact', {
                keywordCase: 'upper',
                tabWidth: 4,
            });
            expect(resolved.keywordCase).toBe('upper');
            expect(resolved.tabWidth).toBe(4);
            expect(resolved.denseOperators).toBe(true);
            expect(resolved.functionCase).toBe('lower');
        });
    });

    describe('preset formatting differences', () => {
        it('produces distinct output for tabularis-default, compact, and verbose', () => {
            const defOut = formatSqlWithStyle(SQL_FORMAT_PREVIEW_SAMPLE, 'postgres', {
                preset: 'tabularis-default',
            });
            const compactOut = formatSqlWithStyle(SQL_FORMAT_PREVIEW_SAMPLE, 'postgres', {
                preset: 'compact',
            });
            const verboseOut = formatSqlWithStyle(SQL_FORMAT_PREVIEW_SAMPLE, 'postgres', {
                preset: 'verbose',
            });

            expect(defOut).not.toBe(compactOut);
            expect(defOut).not.toBe(verboseOut);
            expect(compactOut).not.toBe(verboseOut);

            expect(compactOut).toContain('select');
            expect(compactOut).toContain('u.active=1');
            expect(defOut).toContain('SELECT');
            expect(defOut).toContain('u.active = 1');
            expect(verboseOut).toContain('COUNT(');
        });
    });

    describe('post-format actions', () => {
        it('does not run post-format actions when omitted or false', () => {
            const sql = 'SELECT * FROM users WHERE id = 1';
            expect(applyPostFormatActions(sql)).toBe(sql);
            expect(
                applyPostFormatActions(sql, DEFAULT_SQL_FORMAT_POST_ACTIONS, {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe(sql);
        });

        it('inserts missing semicolons using splitBatches across dialects without breaking compound bodies or GO batches', () => {
            expect(insertMissingSemicolons('SELECT 1')).toBe('SELECT 1;');
            expect(insertMissingSemicolons('SELECT 1;')).toBe('SELECT 1;');
            expect(insertMissingSemicolons('SELECT 1; SELECT 2')).toBe('SELECT 1; SELECT 2;');
            expect(insertMissingSemicolons('   ')).toBe('   ');

            // Compound statements, strings, and trailing comments
            expect(
                insertMissingSemicolons('WITH cte AS (\n  SELECT 1 AS a\n)\nSELECT a\nFROM cte'),
            ).toBe('WITH cte AS (\n  SELECT 1 AS a\n)\nSELECT a\nFROM cte;');
            expect(insertMissingSemicolons("SELECT 'hello\nSELECT world' AS msg")).toBe(
                "SELECT 'hello\nSELECT world' AS msg;",
            );
            expect(insertMissingSemicolons("SELECT 'x' -- trailing")).toBe(
                "SELECT 'x'; -- trailing",
            );
            const undeclaredSyntax = resolveSqlSyntax(undefined);
            expect(
                insertMissingSemicolons("SELECT 'hello\nSELECT world' AS msg", undeclaredSyntax),
            ).toBe("SELECT 'hello\nSELECT world' AS msg;");

            // MySQL compound routine body: BEGIN must never get a semicolon; routine closes once at END.
            const mysqlProc = 'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND';
            expect(insertMissingSemicolons(mysqlProc, 'mysql')).toBe(`${mysqlProc};`);

            // MySQL custom DELIMITER block is already terminated by `//` and stays untouched.
            const mysqlDelim =
                'DELIMITER //\nCREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND //\nDELIMITER ;';
            expect(insertMissingSemicolons(mysqlDelim, 'mysql')).toBe(mysqlDelim);

            // MSSQL T-SQL batches: GO stays an untouched batch separator on its own line.
            expect(insertMissingSemicolons('SELECT 1\nGO\nSELECT 2', 'mssql')).toBe(
                'SELECT 1;\nGO\nSELECT 2;',
            );
            expect(insertMissingSemicolons('SELECT 1;\nGO\nSELECT 2;', 'mssql')).toBe(
                'SELECT 1;\nGO\nSELECT 2;',
            );

            // SQLite trigger body and PostgreSQL BEGIN ATOMIC body stay intact.
            const sqliteTrigger =
                'CREATE TRIGGER t AFTER INSERT ON a\nBEGIN\n  INSERT INTO b VALUES (1);\nEND';
            expect(insertMissingSemicolons(sqliteTrigger, 'sqlite')).toBe(`${sqliteTrigger};`);
            const pgAtomic =
                'CREATE FUNCTION f() RETURNS int LANGUAGE SQL\nBEGIN ATOMIC\n  SELECT 1;\nEND';
            expect(insertMissingSemicolons(pgAtomic, 'postgres')).toBe(`${pgAtomic};`);

            // Oracle `/` terminator is preserved without injecting a stray semicolon.
            expect(insertMissingSemicolons('SELECT 1\n/\nSELECT 2', 'oracle')).toBe(
                'SELECT 1\n/\nSELECT 2;',
            );
        });

        it('does not insert semicolons when a selection is an incomplete statement or already terminated', () => {
            const full = 'SELECT id FROM users';
            expect(
                shouldInsertSemicolonsForSelection(full, 0, 'SELECT id'.length, 'postgres'),
            ).toBe(false);
            expect(shouldInsertSemicolonsForSelection(full, 0, full.length, 'postgres')).toBe(true);
            const terminated = 'SELECT id FROM users; SELECT 2';
            expect(
                shouldInsertSemicolonsForSelection(
                    terminated,
                    0,
                    'SELECT id FROM users'.length,
                    'postgres',
                ),
            ).toBe(false);
            const mssqlBatches = 'SELECT 1\nGO\nSELECT 2';
            expect(
                shouldInsertSemicolonsForSelection(mssqlBatches, 0, 'SELECT 1'.length, 'mssql'),
            ).toBe(true);
        });

        it('extracts simple FROM table names outside literals, comments, and containing CTEs', () => {
            expect(
                extractSimpleFromTableNames(
                    'WITH users AS (SELECT id FROM roles) SELECT \'FROM ignored\' AS msg, id FROM users; -- FROM comment_tbl\nSELECT * FROM users;\nSELECT * FROM public.orders;\nSELECT * FROM "User Accounts"',
                    'postgres',
                ),
            ).toEqual(['roles', 'users', 'orders', 'User Accounts']);
            // In T-SQL/mssql, semicolon-separated statements within one GO batch still end CTE scope.
            expect(
                extractSimpleFromTableNames(
                    'WITH users AS (SELECT id FROM roles) SELECT * FROM users; SELECT * FROM users;',
                    'mssql',
                ),
            ).toEqual(['roles', 'users']);
        });

        it('expands SELECT * with dialect- and capability-aware identifier quoting', () => {
            const sql = 'SELECT * FROM users WHERE active = 1';
            expect(expandSelectStar(sql)).toBe(sql);
            expect(expandSelectStar(sql, {tableColumns: {users: ['id', 'name', 'email']}})).toBe(
                'SELECT id, name, email FROM users WHERE active = 1',
            );
            expect(
                expandSelectStar('SELECT u.* FROM users u', {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe('SELECT u.id, u.email FROM users u');
            // Multi-table joins and comma-joins must remain untouched for bare `*`.
            expect(
                expandSelectStar('SELECT * FROM users CROSS JOIN roles', {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe('SELECT * FROM users CROSS JOIN roles');
            expect(
                expandSelectStar('SELECT * FROM users, roles', {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe('SELECT * FROM users, roles');
            // Quoted alias followed by JOIN must remain untouched.
            expect(
                expandSelectStar('SELECT * FROM users "u" JOIN orders o ON o.user_id = u.id', {
                    tableColumns: {users: ['id', 'email'], orders: ['id']},
                }),
            ).toBe('SELECT * FROM users "u" JOIN orders o ON o.user_id = u.id');
            // CTE shadowing a base table applies only to its containing statement (including mssql).
            expect(
                expandSelectStar(
                    'WITH users AS (SELECT id FROM roles) SELECT * FROM users;\nSELECT * FROM users;',
                    {
                        tableColumns: {users: ['id', 'email']},
                    },
                ),
            ).toBe(
                'WITH users AS (SELECT id FROM roles) SELECT * FROM users;\nSELECT id, email FROM users;',
            );
            expect(
                expandSelectStar(
                    'WITH users AS (SELECT id FROM roles) SELECT * FROM users; SELECT * FROM users;',
                    {
                        tableColumns: {users: ['id', 'email']},
                    },
                    'mssql',
                ),
            ).toBe(
                'WITH users AS (SELECT id FROM roles) SELECT * FROM users; SELECT id, email FROM users;',
            );
            // Columns requiring quoting (spaces, reserved words, mixed-case on Postgres) across dialects.
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {tableColumns: {users: ['id', 'First Name', 'order', 'userId']}},
                    'postgres',
                ),
            ).toBe('SELECT id, "First Name", "order", "userId" FROM users');
            expect(
                expandSelectStar(
                    'SELECT u.* FROM users u',
                    {tableColumns: {users: ['id', 'First Name', 'order', 'userId']}},
                    'postgres',
                ),
            ).toBe('SELECT u.id, u."First Name", u."order", u."userId" FROM users u');
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {tableColumns: {users: ['id', 'First Name', 'order', 'userId']}},
                    'mysql',
                ),
            ).toBe('SELECT id, `First Name`, `order`, userId FROM users');
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {tableColumns: {users: ['id', 'First Name', 'order']}},
                    'mssql',
                ),
            ).toBe('SELECT id, [First Name], [order] FROM users');
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {tableColumns: {users: ['ID', 'id']}},
                    'oracle',
                ),
            ).toBe('SELECT ID, "id" FROM users');
            // Plugin driver path: honours custom capabilities.identifier_quote & sql_dialect.
            const customPluginCaps: DriverCapabilities = {
                ...BASE_CAPABILITIES,
                identifier_quote: '`',
                sql_dialect: 'generic',
            };
            expect(
                expandSelectStar(
                    'SELECT * FROM `User Accounts`',
                    {
                        tableColumns: {'User Accounts': ['id', 'First Name', 'order']},
                        capabilities: customPluginCaps,
                    },
                    'generic',
                ),
            ).toBe('SELECT id, `First Name`, `order` FROM `User Accounts`');
            const bracketPluginCaps: DriverCapabilities = {
                ...BASE_CAPABILITIES,
                identifier_quote: '[',
                sql_dialect: 'postgres',
            };
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {
                        tableColumns: {users: ['id', 'First Name', 'userId']},
                        capabilities: bracketPluginCaps,
                    },
                    'postgres',
                ),
            ).toBe('SELECT id, [First Name], [userId] FROM users');
            // String literals must never be rewritten.
            expect(
                expandSelectStar("SELECT 'SELECT * FROM users' AS q", {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe("SELECT 'SELECT * FROM users' AS q");
            // Enclosing CTEs passed via excludedCtes protect partial selections from base-table rewrites.
            const cteQuery = 'WITH users AS (SELECT id FROM roles) SELECT * FROM users';
            const selectionOffset = cteQuery.indexOf('SELECT * FROM users');
            const enclosingCtes = extractCteNamesAtOffset(cteQuery, selectionOffset, 'postgres');
            expect(enclosingCtes).toEqual(['users']);
            expect(
                extractSimpleFromTableNames('SELECT * FROM users', 'postgres', enclosingCtes),
            ).toEqual([]);
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {tableColumns: {users: ['id', 'email']}, excludedCtes: enclosingCtes},
                    'postgres',
                ),
            ).toBe('SELECT * FROM users');
            expect(
                qualifySelectIdentifiers(
                    'SELECT id FROM users',
                    {tableColumns: {users: ['id', 'email']}, excludedCtes: enclosingCtes},
                    'postgres',
                ),
            ).toBe('SELECT id FROM users');
        });

        it('qualifies bare and quoted columns with dialect- and capability-aware identifier quoting', () => {
            const sql = 'SELECT id, email FROM users';
            expect(qualifySelectIdentifiers(sql)).toBe(sql);
            expect(qualifySelectIdentifiers(sql, {tableColumns: {users: ['id', 'email']}})).toBe(
                'SELECT users.id, users.email FROM users',
            );
            expect(
                qualifySelectIdentifiers('SELECT id, u.email FROM users u', {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe('SELECT u.id, u.email FROM users u');
            // Preserves string literals and explicit/implicit output aliases while qualifying column identifiers.
            expect(
                qualifySelectIdentifiers(
                    'SELECT \'id\', id AS "order", email email FROM users',
                    {tableColumns: {users: ['id', 'email', 'order']}},
                    'postgres',
                ),
            ).toBe('SELECT \'id\', users.id AS "order", users.email email FROM users');
            // Quotes column names and qualifiers requiring quotes on PostgreSQL, MySQL, and plugin capabilities.
            expect(
                qualifySelectIdentifiers(
                    'SELECT id, "First Name", "order", "userId" FROM "User Accounts"',
                    {
                        tableColumns: {
                            'User Accounts': ['id', 'First Name', 'order', 'userId'],
                        },
                    },
                    'postgres',
                ),
            ).toBe(
                'SELECT "User Accounts".id, "User Accounts"."First Name", "User Accounts"."order", "User Accounts"."userId" FROM "User Accounts"',
            );
            expect(
                qualifySelectIdentifiers(
                    'SELECT id, `First Name`, `order` FROM `user orders`',
                    {tableColumns: {'user orders': ['id', 'First Name', 'order']}},
                    'mysql',
                ),
            ).toBe(
                'SELECT `user orders`.id, `user orders`.`First Name`, `user orders`.`order` FROM `user orders`',
            );
            const customPluginCaps: DriverCapabilities = {
                ...BASE_CAPABILITIES,
                identifier_quote: '[',
                sql_dialect: 'generic',
            };
            expect(
                qualifySelectIdentifiers(
                    'SELECT id, [First Name] FROM [My Users]',
                    {
                        tableColumns: {'My Users': ['id', 'First Name']},
                        capabilities: customPluginCaps,
                    },
                    'generic',
                ),
            ).toBe('SELECT [My Users].id, [My Users].[First Name] FROM [My Users]');
            expect(
                qualifySelectIdentifiers('SELECT id FROM users CROSS JOIN roles', {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe('SELECT id FROM users CROSS JOIN roles');
            // Bind params, qualifier before dot, CAST target type, and nested subquery scope stay untouched.
            expect(
                qualifySelectIdentifiers('SELECT :id + 1, lower(:id), @id, $id FROM users', {
                    tableColumns: {users: ['id']},
                }),
            ).toBe('SELECT :id + 1, lower(:id), @id, $id FROM users');
            expect(
                qualifySelectIdentifiers('SELECT id.email FROM users id', {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe('SELECT id.email FROM users id');
            expect(
                qualifySelectIdentifiers('SELECT CAST(id AS text) FROM users', {
                    tableColumns: {users: ['id', 'text']},
                }),
            ).toBe('SELECT CAST(users.id AS text) FROM users');
            expect(
                qualifySelectIdentifiers(
                    'SELECT id, (SELECT id FROM orders) AS order_id FROM users',
                    {tableColumns: {users: ['id'], orders: ['id']}},
                ),
            ).toBe('SELECT id, (SELECT id FROM orders) AS order_id FROM users');
            expect(
                qualifySelectIdentifiers(
                    'WITH users AS (SELECT id FROM roles) SELECT id FROM users;\nSELECT id FROM users;',
                    {tableColumns: {users: ['id', 'email']}},
                ),
            ).toBe(
                'WITH users AS (SELECT id FROM roles) SELECT id FROM users;\nSELECT users.id FROM users;',
            );
            expect(
                qualifySelectIdentifiers(
                    'WITH users AS (SELECT id FROM roles) SELECT id FROM users; SELECT id FROM users;',
                    {tableColumns: {users: ['id', 'email']}},
                    'mssql',
                ),
            ).toBe(
                'WITH users AS (SELECT id FROM roles) SELECT id FROM users; SELECT users.id FROM users;',
            );
        });

        it('folds unquoted column identifiers per dialect before exact matching', () => {
            // PostgreSQL folds unquoted identifiers to lowercase and matches quoted ones
            // case-sensitively, so `userId` stays bound to `userid` instead of switching to `"userId"`.
            expect(
                qualifySelectIdentifiers(
                    'SELECT userid, userId, "userId" FROM people',
                    {tableColumns: {people: ['userId', 'userid']}},
                    'postgres',
                ),
            ).toBe('SELECT people.userid, people.userid, people."userId" FROM people');
            expect(
                qualifySelectIdentifiers(
                    'SELECT userId, "userId" FROM people',
                    {tableColumns: {people: ['userId']}},
                    'postgres',
                ),
            ).toBe('SELECT userId, people."userId" FROM people');
            expect(
                qualifySelectIdentifiers(
                    'SELECT ID, "ID", EMAIL FROM people',
                    {tableColumns: {people: ['id', 'email']}},
                    'postgres',
                ),
            ).toBe('SELECT people.id, "ID", people.email FROM people');

            // Oracle folds unquoted identifiers to uppercase and matches quoted ones case-sensitively.
            expect(
                qualifySelectIdentifiers(
                    'SELECT userid, userId, "userId" FROM people',
                    {tableColumns: {people: ['USERID', 'userId']}},
                    'oracle',
                ),
            ).toBe('SELECT people.USERID, people.USERID, people."userId" FROM people');
            expect(
                qualifySelectIdentifiers(
                    'SELECT userId, "userId" FROM people',
                    {tableColumns: {people: ['userId']}},
                    'oracle',
                ),
            ).toBe('SELECT userId, people."userId" FROM people');

            // Plugin drivers follow `capabilities.sql_dialect` rather than hardcoded driver names.
            const oraclePluginCaps: DriverCapabilities = {
                ...BASE_CAPABILITIES,
                identifier_quote: '"',
                sql_dialect: 'oracle',
            };
            expect(
                qualifySelectIdentifiers(
                    'SELECT userid, userId, "userId" FROM people',
                    {
                        tableColumns: {people: ['USERID', 'userId']},
                        capabilities: oraclePluginCaps,
                    },
                    'generic',
                ),
            ).toBe('SELECT people.USERID, people.USERID, people."userId" FROM people');

            // Non-folding dialects (MySQL, MSSQL, SQLite, generic) keep exact-first / case-insensitive matching.
            expect(
                qualifySelectIdentifiers(
                    'SELECT userid, userId FROM people',
                    {tableColumns: {people: ['userId']}},
                    'mysql',
                ),
            ).toBe('SELECT people.userId, people.userId FROM people');
            expect(
                qualifySelectIdentifiers(
                    'SELECT userId FROM people',
                    {tableColumns: {people: ['userId']}},
                    'generic',
                ),
            ).toBe('SELECT people.userId FROM people');

            // Own-property check prevents prototype collisions (e.g. `Constructor` folding to `constructor`).
            expect(
                qualifySelectIdentifiers(
                    'SELECT id FROM Constructor',
                    {tableColumns: {Constructor: ['id']}},
                    'postgres',
                ),
            ).toBe('SELECT Constructor.id FROM Constructor');
            expect(
                expandSelectStar(
                    'SELECT * FROM Constructor',
                    {tableColumns: {Constructor: ['id']}},
                    'postgres',
                ),
            ).toBe('SELECT id FROM Constructor');
        });

        it('scopes SELECT ... FROM qualification per statement without spanning FROM-less queries', () => {
            expect(
                qualifySelectIdentifiers(
                    'SELECT 1, 2;\nSELECT id, userid FROM people',
                    {tableColumns: {people: ['id', 'userid']}},
                    'postgres',
                ),
            ).toBe('SELECT 1, 2;\nSELECT people.id, people.userid FROM people');

            // A FROM-less SELECT before another SELECT must never have its own tokens qualified.
            expect(
                qualifySelectIdentifiers(
                    'SELECT id;\nSELECT email FROM users',
                    {tableColumns: {users: ['id', 'email']}},
                    'postgres',
                ),
            ).toBe('SELECT id;\nSELECT users.email FROM users');

            // MSSQL semicolon-separated, semicolon-less, and GO-separated statements.
            expect(
                qualifySelectIdentifiers(
                    'SELECT 1, 2; SELECT id, userid FROM people;',
                    {tableColumns: {people: ['id', 'userid']}},
                    'mssql',
                ),
            ).toBe('SELECT 1, 2; SELECT people.id, people.userid FROM people;');
            expect(
                qualifySelectIdentifiers(
                    'SELECT 1, 2\nSELECT id, userid FROM people',
                    {tableColumns: {people: ['id', 'userid']}},
                    'mssql',
                ),
            ).toBe('SELECT 1, 2\nSELECT people.id, people.userid FROM people');
            expect(
                qualifySelectIdentifiers(
                    'SELECT id FROM users\nGO\nSELECT email FROM orders',
                    {tableColumns: {users: ['id'], orders: ['email']}},
                    'mssql',
                ),
            ).toBe('SELECT users.id FROM users\nGO\nSELECT orders.email FROM orders');

            // Set operations and CTE bodies do not cause SELECT scanning to swallow later SELECTs.
            expect(
                qualifySelectIdentifiers(
                    'SELECT 1, 2\nUNION\nSELECT id, email FROM users',
                    {tableColumns: {users: ['id', 'email']}},
                    'postgres',
                ),
            ).toBe('SELECT 1, 2\nUNION\nSELECT users.id, users.email FROM users');
            expect(
                qualifySelectIdentifiers(
                    'SELECT id FROM users\nUNION ALL\nSELECT id FROM orders',
                    {tableColumns: {users: ['id'], orders: ['id']}},
                    'postgres',
                ),
            ).toBe('SELECT users.id FROM users\nUNION ALL\nSELECT orders.id FROM orders');
            expect(
                qualifySelectIdentifiers(
                    'WITH a AS (SELECT 1) SELECT id, email FROM users',
                    {tableColumns: {users: ['id', 'email']}},
                    'postgres',
                ),
            ).toBe('WITH a AS (SELECT 1) SELECT users.id, users.email FROM users');
            expect(
                qualifySelectIdentifiers(
                    'WITH a AS (SELECT id FROM users), b AS (SELECT email FROM users) SELECT * FROM a',
                    {tableColumns: {users: ['id', 'email']}},
                    'postgres',
                ),
            ).toBe(
                'WITH a AS (SELECT users.id FROM users), b AS (SELECT users.email FROM users) SELECT * FROM a',
            );

            // Parenthesized FROM (e.g. EXTRACT), dotted member names, schema-qualified tables,
            // and WHERE subqueries remain safe; EXTRACT field tokens are never qualified even when
            // the table has a column of the same name.
            expect(
                qualifySelectIdentifiers(
                    'SELECT EXTRACT(YEAR FROM created_at), id FROM users',
                    {tableColumns: {users: ['year', 'created_at', 'id']}},
                    'postgres',
                ),
            ).toBe('SELECT EXTRACT(YEAR FROM users.created_at), users.id FROM users');
            expect(
                qualifySelectIdentifiers(
                    'SELECT EXTRACT(YEAR FROM EXTRACT(EPOCH FROM created_at)) AS year FROM users',
                    {tableColumns: {users: ['year', 'epoch', 'created_at']}},
                    'postgres',
                ),
            ).toBe(
                'SELECT EXTRACT(YEAR FROM EXTRACT(EPOCH FROM users.created_at)) AS year FROM users',
            );
            // Unquoted SQL value keywords (e.g. CURRENT_DATE, USER on PostgreSQL) stay unqualified,
            // while explicitly quoted columns of the same name are still qualified.
            expect(
                qualifySelectIdentifiers(
                    'SELECT EXTRACT(YEAR FROM CURRENT_DATE), EXTRACT(YEAR FROM "current_date"), user, "user", created_at FROM users',
                    {tableColumns: {users: ['current_date', 'user', 'created_at']}},
                    'postgres',
                ),
            ).toBe(
                'SELECT EXTRACT(YEAR FROM CURRENT_DATE), EXTRACT(YEAR FROM users."current_date"), user, users."user", users.created_at FROM users',
            );
            expect(
                qualifySelectIdentifiers(
                    'SELECT user, id FROM logs',
                    {tableColumns: {logs: ['user', 'id']}},
                    'mysql',
                ),
            ).toBe('SELECT logs.`user`, logs.id FROM logs');
            // MySQL UTC_DATE/UTC_TIME/UTC_TIMESTAMP are reserved niladic value keywords on MySQL,
            // while regular columns of the same name are qualified on PostgreSQL or when quoted.
            expect(
                qualifySelectIdentifiers(
                    'SELECT UTC_DATE, `utc_date`, id FROM t',
                    {tableColumns: {t: ['utc_date', 'id']}},
                    'mysql',
                ),
            ).toBe('SELECT UTC_DATE, t.utc_date, t.id FROM t');
            expect(
                qualifySelectIdentifiers(
                    'SELECT utc_date FROM t',
                    {tableColumns: {t: ['utc_date']}},
                    'postgres',
                ),
            ).toBe('SELECT t.utc_date FROM t');
            // SQLite resolves TRUE and CURRENT_USER to real columns when present in metadata,
            // while keeping genuine value keywords such as CURRENT_DATE unqualified.
            expect(
                qualifySelectIdentifiers(
                    'SELECT true, current_user, CURRENT_DATE, id FROM flags',
                    {tableColumns: {flags: ['true', 'current_user', 'current_date', 'id']}},
                    'sqlite',
                ),
            ).toBe('SELECT flags."true", flags."current_user", CURRENT_DATE, flags.id FROM flags');
            expect(
                qualifySelectIdentifiers(
                    'SELECT u.from, u.select, id FROM users u',
                    {tableColumns: {users: ['id', 'from', 'select']}},
                    'postgres',
                ),
            ).toBe('SELECT u.from, u.select, u.id FROM users u');
            expect(
                qualifySelectIdentifiers(
                    'SELECT id FROM public.users',
                    {tableColumns: {users: ['id'], public: ['id']}},
                    'postgres',
                ),
            ).toBe('SELECT id FROM public.users');
            expect(
                qualifySelectIdentifiers(
                    'SELECT id FROM users WHERE id IN (SELECT user_id FROM orders)',
                    {tableColumns: {users: ['id'], orders: ['user_id']}},
                    'postgres',
                ),
            ).toBe('SELECT users.id FROM users WHERE id IN (SELECT orders.user_id FROM orders)');
            expect(
                qualifySelectIdentifiers(
                    'SELECT id FROM users WHERE id IN (SELECT id FROM orders)',
                    {tableColumns: {users: ['id'], orders: ['id']}},
                    'postgres',
                ),
            ).toBe('SELECT users.id FROM users WHERE id IN (SELECT orders.id FROM orders)');
        });

        it('applies insertSemicolons inside formatSqlWithStyle only when enabled', () => {
            const sql = 'select id from users where id = 1';
            const off = formatSqlWithStyle(sql, 'postgres', {
                preset: 'tabularis-default',
                postActions: {insertSemicolons: false},
            });
            const on = formatSqlWithStyle(sql, 'postgres', {
                preset: 'tabularis-default',
                postActions: {insertSemicolons: true},
            });
            expect(off.trimEnd().endsWith(';')).toBe(false);
            expect(on.trimEnd().endsWith(';')).toBe(true);
        });
    });

    describe('export/import JSON round-trip', () => {
        it('round-trips a style bundle losslessly', () => {
            const exported = exportSqlFormatStyleJson({
                preset: 'compact',
                options: {
                    ...resolveSqlFormatPreset('compact'),
                    tabWidth: 4,
                },
                postActions: {
                    insertSemicolons: true,
                    qualifyIdentifiers: false,
                    expandStar: true,
                },
            });

            const parsed = importSqlFormatStyleJson(exported);
            expect(parsed).toEqual({
                ok: true,
                style: {
                    schemaVersion: SQL_FORMAT_STYLE_SCHEMA_VERSION,
                    preset: 'compact',
                    options: {
                        keywordCase: 'lower',
                        functionCase: 'lower',
                        indentStyle: 'standard',
                        tabWidth: 4,
                        useTabs: false,
                        linesBetweenQueries: 0,
                        denseOperators: true,
                    },
                    postActions: {
                        insertSemicolons: true,
                        qualifyIdentifiers: false,
                        expandStar: true,
                    },
                },
            });
        });

        it('rejects malformed or invalid payloads with structured error codes', () => {
            expect(importSqlFormatStyleJson('not json')).toEqual({
                ok: false,
                error: {code: 'invalidJson'},
            });
            expect(importSqlFormatStyleJson('[]')).toEqual({
                ok: false,
                error: {code: 'notAnObject'},
            });
            expect(importSqlFormatStyleJson(JSON.stringify({schemaVersion: 99}))).toEqual({
                ok: false,
                error: {code: 'unsupportedSchemaVersion', value: '99'},
            });
            expect(
                importSqlFormatStyleJson(
                    JSON.stringify({
                        schemaVersion: 1,
                        preset: 'unknown',
                        options: resolveSqlFormatPreset('compact'),
                    }),
                ),
            ).toEqual({
                ok: false,
                error: {code: 'unknownPreset', value: 'unknown'},
            });
            expect(
                importSqlFormatStyleJson(
                    JSON.stringify({
                        schemaVersion: 1,
                        preset: 'compact',
                        options: {...resolveSqlFormatPreset('compact'), tabWidth: 0},
                    }),
                ),
            ).toEqual({
                ok: false,
                error: {code: 'invalidField', field: 'tabWidth'},
            });
            expect(importSqlFormatStyleJson('{"schemaVersion":{"toString":null}}').ok).toBe(false);
            expect(
                importSqlFormatStyleJson('{"schemaVersion":1,"preset":{"toString":null}}').ok,
            ).toBe(false);
        });
    });

    describe('findMissingSemicolons', () => {
        it('returns the offsets that insertMissingSemicolons fills', () => {
            const sql = 'SELECT 1\nGO\nSELECT 2 -- last\nGO';
            expect(findMissingSemicolons(sql, 'mssql')).toEqual([8, 20]);
            expect(insertMissingSemicolons(sql, 'mssql')).toBe(
                'SELECT 1;\nGO\nSELECT 2; -- last\nGO',
            );
            expect(findMissingSemicolons('SELECT 1;\n', 'postgres')).toEqual([]);
            expect(findMissingSemicolons('  \n ')).toEqual([]);
        });

        it('never splits lines that the splitter reads as one statement', () => {
            const oneStatement: Array<[string, string]> = [
                ['WITH x AS (SELECT 1 AS a)\nINSERT INTO t\nSELECT a FROM x', 'postgres'],
                ['INSERT INTO t (a)\nWITH x AS (SELECT 1 AS a)\nSELECT a FROM x', 'mysql'],
                ['CREATE TABLE t2 AS\nWITH x AS (SELECT 1 AS a)\nSELECT a FROM x', 'postgres'],
                [
                    'CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW\nINSERT INTO log VALUES (1)',
                    'mysql',
                ],
                ['GRANT SELECT ON t TO bob\nWITH GRANT OPTION', 'postgres'],
                ['ALTER ROLE bob\nWITH LOGIN', 'postgres'],
                ['SELECT a FROM t\nWITH (NOLOCK)', 'mssql'],
                ['EXPLAIN (ANALYZE)\nUPDATE t SET a = 1', 'postgres'],
                ['CREATE RULE r AS ON INSERT TO t DO ALSO\nINSERT INTO log VALUES (1)', 'postgres'],
                ['SELECT 1\nSELECT 2', 'postgres'],
            ];
            for (const [sql, dialect] of oneStatement) {
                expect(insertMissingSemicolons(`${sql};`, dialect)).toBe(`${sql};`);
                expect(findMissingSemicolons(sql, dialect)).toEqual([sql.length]);
            }
            const delimited =
                'DELIMITER //\nCREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW\nINSERT INTO log VALUES (1)//\nDELIMITER ;';
            expect(insertMissingSemicolons(delimited, 'mysql')).toBe(delimited);
        });

        it('stays out of strings, comments, $$ bodies and BEGIN ... END, and is idempotent', () => {
            const cases: Array<[string, string, string]> = [
                ["SELECT 'a\nb' AS x -- c\n", 'postgres', "SELECT 'a\nb' AS x; -- c\n"],
                [
                    'CREATE FUNCTION f() RETURNS int AS $$ SELECT 1\nSELECT 2 $$ LANGUAGE sql',
                    'postgres',
                    'CREATE FUNCTION f() RETURNS int AS $$ SELECT 1\nSELECT 2 $$ LANGUAGE sql;',
                ],
                [
                    'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2\nEND',
                    'mysql',
                    'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  SELECT 2\nEND;',
                ],
            ];
            for (const [sql, dialect, expected] of cases) {
                expect(insertMissingSemicolons(sql, dialect)).toBe(expected);
                expect(insertMissingSemicolons(expected, dialect)).toBe(expected);
            }
        });
    });

    describe('expandSelectStar keeps its single-table rules', () => {
        // Pinned output of the formatter (as of #2044): the editor action's
        // join-aware expansion must not change what Format SQL does.
        const tableColumns = {users: ['id', 'email'], orders: ['id', 'user_id']};
        const join = 'FROM users u JOIN orders o ON o.user_id = u.id';

        it('leaves DISTINCT, mixed lists, joins and later joined tables alone', () => {
            const unchanged = [
                'SELECT DISTINCT * FROM users',
                'SELECT id, * FROM users',
                `SELECT o.* ${join}`,
                `SELECT * ${join}`,
            ];
            for (const sql of unchanged) {
                expect(expandSelectStar(sql, {tableColumns}, 'postgres')).toBe(sql);
            }
        });

        it('expands the first table and statements without a semicolon as before', () => {
            expect(expandSelectStar(`SELECT u.* ${join}`, {tableColumns}, 'postgres')).toBe(
                `SELECT u.id, u.email ${join}`,
            );
            expect(
                expandSelectStar('SELECT * FROM users\nSELECT * FROM orders', {tableColumns}),
            ).toBe('SELECT id, email FROM users\nSELECT id, user_id FROM orders');
            expect(
                expandSelectStar(
                    `SELECT * FROM users\nGO\nSELECT o.* ${join}\nGO`,
                    {tableColumns},
                    'mssql',
                ),
            ).toBe(`SELECT id, email FROM users\nGO\nSELECT o.* ${join}\nGO`);
        });

        it('formats them as before', () => {
            const postActions = {expandStar: true, insertSemicolons: true};
            const format = (sql: string, dialect: string) =>
                formatSqlWithStyle(sql, dialect, {postActions, context: {tableColumns}});
            expect(format('SELECT DISTINCT * FROM users', 'postgres')).toBe(
                'SELECT DISTINCT\n  *\nFROM\n  users;',
            );
            expect(format(`SELECT o.* ${join}`, 'postgres')).toBe(
                'SELECT\n  o.*\nFROM\n  users u\n  JOIN orders o ON o.user_id = u.id;',
            );
            expect(format('SELECT * FROM users\nSELECT * FROM orders', 'postgres')).toBe(
                'SELECT\n  id,\n  email\nFROM\n  users\nSELECT\n  id,\n  user_id\nFROM\n  orders;',
            );
            expect(format(`SELECT * FROM users\nGO\nSELECT o.* ${join}\nGO`, 'mssql')).toBe(
                'SELECT\n  id,\n  email\nFROM\n  users;\nGO\nSELECT\n  o.*\nFROM\n  users u\n  JOIN orders o ON o.user_id = u.id;\nGO',
            );
        });
    });
});
