import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
    applyPostFormatActions,
    DEFAULT_SQL_FORMAT_POST_ACTIONS,
    DEFAULT_SQL_FORMAT_PRESET,
    expandSelectStar,
    exportSqlFormatStyleJson,
    extractCteNamesAtOffset,
    extractSimpleFromTableNames,
    formatSqlWithStyle,
    importSqlFormatStyleJson,
    insertMissingSemicolons,
    loadSqlFormatStylePrefs,
    qualifySelectIdentifiers,
    resetInMemorySqlFormatStylePrefs,
    resolveSqlFormatOptions,
    resolveSqlFormatPreset,
    saveSqlFormatStylePrefs,
    shouldInsertSemicolonsForSelection,
    SQL_FORMAT_PREVIEW_SAMPLE,
    SQL_FORMAT_STYLE_SCHEMA_VERSION,
    SQL_FORMAT_STYLE_STORAGE_KEY,
} from '@/utils/sqlFormatStyles';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';

describe('sqlFormatStyles', () => {
    beforeEach(() => {
        localStorage.clear();
        resetInMemorySqlFormatStylePrefs();
    });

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

        it('inserts missing semicolons for single and multiple statements', () => {
            expect(insertMissingSemicolons('SELECT 1')).toBe('SELECT 1;');
            expect(insertMissingSemicolons('SELECT 1;')).toBe('SELECT 1;');
            expect(insertMissingSemicolons('SELECT 1\nSELECT 2')).toBe('SELECT 1;\nSELECT 2;');
            expect(insertMissingSemicolons('SELECT 1\n\nSELECT 2')).toBe('SELECT 1;\n\nSELECT 2;');
            expect(insertMissingSemicolons('   ')).toBe('   ');
        });

        it('does not insert semicolons inside compound statements, strings, or comments', () => {
            expect(
                insertMissingSemicolons('WITH cte AS (\n  SELECT 1 AS a\n)\nSELECT a\nFROM cte'),
            ).toBe('WITH cte AS (\n  SELECT 1 AS a\n)\nSELECT a\nFROM cte;');
            expect(insertMissingSemicolons('INSERT INTO t (a)\nSELECT a\nFROM s')).toBe(
                'INSERT INTO t (a)\nSELECT a\nFROM s;',
            );
            expect(insertMissingSemicolons('SELECT 1\nUNION\nSELECT 2')).toBe(
                'SELECT 1\nUNION\nSELECT 2;',
            );
            expect(insertMissingSemicolons('CREATE VIEW v AS\nSELECT 1')).toBe(
                'CREATE VIEW v AS\nSELECT 1;',
            );
            expect(insertMissingSemicolons('EXPLAIN\nSELECT 1')).toBe('EXPLAIN\nSELECT 1;');
            expect(insertMissingSemicolons("SELECT 'hello\nSELECT world' AS msg")).toBe(
                "SELECT 'hello\nSELECT world' AS msg;",
            );
            expect(insertMissingSemicolons('SELECT 1 -- note\nSELECT 2')).toBe(
                'SELECT 1; -- note\nSELECT 2;',
            );
            expect(insertMissingSemicolons("SELECT 'x'")).toBe("SELECT 'x';");
            expect(insertMissingSemicolons("SELECT 'x' -- trailing")).toBe(
                "SELECT 'x'; -- trailing",
            );
            expect(insertMissingSemicolons("SELECT 'x'\nSELECT 'y'")).toBe(
                "SELECT 'x';\nSELECT 'y';",
            );
            const undeclaredSyntax = resolveSqlSyntax(undefined);
            expect(
                insertMissingSemicolons("SELECT 'hello\nSELECT world' AS msg", undeclaredSyntax),
            ).toBe("SELECT 'hello\nSELECT world' AS msg;");
            expect(insertMissingSemicolons('SELECT "a\nSELECT" FROM users')).toBe(
                'SELECT "a\nSELECT" FROM users;',
            );
            // Routine bodies under CREATE must not get `;` after BEGIN/THEN/ELSE,
            // while a standalone transaction BEGIN still gets its semicolon.
            expect(insertMissingSemicolons('CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND')).toBe(
                'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND;',
            );
            expect(insertMissingSemicolons('BEGIN\nSELECT 1')).toBe('BEGIN;\nSELECT 1;');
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
            const twoStmts = 'SELECT id FROM users\nSELECT name FROM roles';
            expect(
                shouldInsertSemicolonsForSelection(
                    twoStmts,
                    0,
                    'SELECT id FROM users'.length,
                    'postgres',
                ),
            ).toBe(true);
        });

        it('extracts simple FROM table names outside literals, comments, and containing CTEs', () => {
            expect(
                extractSimpleFromTableNames(
                    "WITH users AS (SELECT id FROM roles) SELECT 'FROM ignored' AS msg, id FROM users; -- FROM comment_tbl\nSELECT * FROM users;\nSELECT * FROM public.orders",
                    'postgres',
                ),
            ).toEqual(['roles', 'users', 'orders']);
            // In T-SQL/mssql, semicolon-separated statements within one GO batch still end CTE scope.
            expect(
                extractSimpleFromTableNames(
                    'WITH users AS (SELECT id FROM roles) SELECT * FROM users; SELECT * FROM users;',
                    'mssql',
                ),
            ).toEqual(['roles', 'users']);
        });

        it('expands SELECT * only when metadata is provided', () => {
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
            // Reserved keywords, case-sensitive names, and special-char columns must be quoted per dialect in both branches.
            expect(
                expandSelectStar(
                    'WITH users AS (SELECT id FROM roles) SELECT * FROM users;\nSELECT * FROM users;',
                    {tableColumns: {users: ['id', 'order', 'ID', 'display name']}},
                    'postgres',
                ),
            ).toBe(
                'WITH users AS (SELECT id FROM roles) SELECT * FROM users;\nSELECT id, "order", "ID", "display name" FROM users;',
            );
            expect(
                expandSelectStar(
                    'SELECT u.* FROM users u',
                    {tableColumns: {users: ['id', 'order', 'ID']}},
                    'postgres',
                ),
            ).toBe('SELECT u.id, u."order", u."ID" FROM users u');
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {tableColumns: {users: ['id', 'order', 'display name']}},
                    'mysql',
                ),
            ).toBe('SELECT id, `order`, `display name` FROM users');
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {tableColumns: {users: ['id', 'order']}},
                    'mssql',
                ),
            ).toBe('SELECT id, [order] FROM users');
            expect(
                expandSelectStar(
                    'SELECT * FROM users',
                    {tableColumns: {users: ['ID', 'id']}},
                    'oracle',
                ),
            ).toBe('SELECT ID, "id" FROM users');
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

        it('qualifies bare columns when metadata is provided', () => {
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
            // Must preserve literals, quoted identifiers, comments, explicit aliases, and implicit aliases.
            expect(
                qualifySelectIdentifiers('SELECT \'id\', "id", id AS id, email email FROM users', {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe('SELECT \'id\', "id", users.id AS id, users.email email FROM users');
            expect(
                qualifySelectIdentifiers('SELECT id FROM users CROSS JOIN roles', {
                    tableColumns: {users: ['id', 'email']},
                }),
            ).toBe('SELECT id FROM users CROSS JOIN roles');
            // SQLite bracket-quoted identifiers, bind params, qualifier before dot, CAST target type, and nested subquery scope.
            expect(
                qualifySelectIdentifiers(
                    'SELECT [id] FROM users',
                    {tableColumns: {users: ['id']}},
                    'sqlite',
                ),
            ).toBe('SELECT [id] FROM users');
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

    describe('preferences persistence', () => {
        it('returns defaults when storage is empty or malformed', () => {
            expect(loadSqlFormatStylePrefs()).toEqual({
                preset: DEFAULT_SQL_FORMAT_PRESET,
                postActions: DEFAULT_SQL_FORMAT_POST_ACTIONS,
            });
            localStorage.setItem(SQL_FORMAT_STYLE_STORAGE_KEY, '{not json');
            expect(loadSqlFormatStylePrefs()).toEqual({
                preset: DEFAULT_SQL_FORMAT_PRESET,
                postActions: DEFAULT_SQL_FORMAT_POST_ACTIONS,
            });
        });

        it('saves and reloads preset and post-action toggles', () => {
            expect(
                saveSqlFormatStylePrefs({
                    preset: 'verbose',
                    postActions: {
                        insertSemicolons: true,
                        qualifyIdentifiers: false,
                        expandStar: true,
                    },
                }),
            ).toBe(true);
            expect(loadSqlFormatStylePrefs()).toEqual({
                preset: 'verbose',
                postActions: {
                    insertSemicolons: true,
                    qualifyIdentifiers: false,
                    expandStar: true,
                },
            });
        });

        it('prefers in-memory session prefs over stale localStorage when localStorage.setItem throws', () => {
            expect(
                saveSqlFormatStylePrefs({
                    preset: 'verbose',
                    postActions: {
                        insertSemicolons: false,
                        qualifyIdentifiers: false,
                        expandStar: true,
                    },
                }),
            ).toBe(true);

            const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
                throw new Error('QuotaExceededError');
            });
            try {
                const persisted = saveSqlFormatStylePrefs({
                    preset: 'compact',
                    postActions: {
                        insertSemicolons: true,
                        qualifyIdentifiers: false,
                        expandStar: false,
                    },
                });
                expect(persisted).toBe(false);
                // Must return the newly saved session prefs instead of the stale localStorage entry.
                expect(loadSqlFormatStylePrefs()).toEqual({
                    preset: 'compact',
                    postActions: {
                        insertSemicolons: true,
                        qualifyIdentifiers: false,
                        expandStar: false,
                    },
                });
            } finally {
                spy.mockRestore();
            }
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

        it('rejects malformed or invalid payloads', () => {
            expect(importSqlFormatStyleJson('not json').ok).toBe(false);
            expect(importSqlFormatStyleJson('[]').ok).toBe(false);
            expect(importSqlFormatStyleJson(JSON.stringify({schemaVersion: 99})).ok).toBe(false);
            expect(
                importSqlFormatStyleJson(
                    JSON.stringify({
                        schemaVersion: 1,
                        preset: 'unknown',
                        options: resolveSqlFormatPreset('compact'),
                    }),
                ).ok,
            ).toBe(false);
            expect(
                importSqlFormatStyleJson(
                    JSON.stringify({
                        schemaVersion: 1,
                        preset: 'compact',
                        options: {...resolveSqlFormatPreset('compact'), tabWidth: 0},
                    }),
                ).ok,
            ).toBe(false);
            expect(importSqlFormatStyleJson('{"schemaVersion":{"toString":null}}').ok).toBe(false);
            expect(
                importSqlFormatStyleJson('{"schemaVersion":1,"preset":{"toString":null}}').ok,
            ).toBe(false);
        });
    });
});
