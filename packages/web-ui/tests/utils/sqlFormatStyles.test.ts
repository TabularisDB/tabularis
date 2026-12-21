import {beforeEach, describe, expect, it} from 'vitest';
import {
    applyPostFormatActions,
    DEFAULT_SQL_FORMAT_POST_ACTIONS,
    DEFAULT_SQL_FORMAT_PRESET,
    expandSelectStar,
    exportSqlFormatStyleJson,
    formatSqlWithStyle,
    importSqlFormatStyleJson,
    insertMissingSemicolons,
    loadSqlFormatStylePrefs,
    qualifySelectIdentifiers,
    resolveSqlFormatOptions,
    resolveSqlFormatPreset,
    saveSqlFormatStylePrefs,
    SQL_FORMAT_PREVIEW_SAMPLE,
    SQL_FORMAT_STYLE_SCHEMA_VERSION,
    SQL_FORMAT_STYLE_STORAGE_KEY,
} from '@/utils/sqlFormatStyles';

describe('sqlFormatStyles', () => {
    beforeEach(() => {
        localStorage.clear();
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
            saveSqlFormatStylePrefs({
                preset: 'verbose',
                postActions: {
                    insertSemicolons: true,
                    qualifyIdentifiers: false,
                    expandStar: true,
                },
            });
            expect(loadSqlFormatStylePrefs()).toEqual({
                preset: 'verbose',
                postActions: {
                    insertSemicolons: true,
                    qualifyIdentifiers: false,
                    expandStar: true,
                },
            });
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
        });
    });
});
