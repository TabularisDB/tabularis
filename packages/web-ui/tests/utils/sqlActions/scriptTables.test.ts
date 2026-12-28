import {describe, expect, it} from 'vitest';
import {
    createLocalTableChecker,
    findCreatedTable,
    findCteNames,
} from '@/utils/sqlActions/scriptTables';
import {tokenizeScript, tokenizeSql} from '@/utils/sqlActions/tokens';
import {buildProtectedSpans, effectiveIdentifierQuoteRules} from '@/utils/sqlFormatStyles';

function tokenize(sql: string, dialect: string) {
    const rules = effectiveIdentifierQuoteRules(dialect);
    return {
        tokens: tokenizeSql(sql, 0, sql.length, buildProtectedSpans(sql, dialect, rules), rules),
        rules,
    };
}

function checker(sql: string, dialect: string, inherited?: string[]) {
    const {statements, rules} = tokenizeScript(sql, dialect);
    return createLocalTableChecker(statements, rules, inherited);
}

describe('scriptTables', () => {
    describe('findCteNames', () => {
        it('reads every CTE of a WITH list, whatever sits between AS and the body', () => {
            const {tokens, rules} = tokenize(
                'WITH RECURSIVE a (n) AS (SELECT 1), "B" AS NOT MATERIALIZED (SELECT 2), c AS /* x */ (SELECT 3) SELECT 1',
                'postgres',
            );
            expect(findCteNames(tokens, rules)).toEqual(['a', 'B', 'c']);
        });

        it('ignores WITH clauses that declare no CTE', () => {
            const {tokens, rules} = tokenize(
                'SELECT a FROM t WITH (NOLOCK) GROUP BY a WITH ROLLUP',
                'mssql',
            );
            expect(findCteNames(tokens, rules)).toEqual([]);
        });
    });

    describe('findCreatedTable', () => {
        it('reads the table a CREATE TABLE statement creates', () => {
            const created = [
                ['CREATE TABLE users (id INT)', {name: 'users'}],
                [
                    'CREATE TEMPORARY TABLE IF NOT EXISTS app.`Users` (id INT)',
                    {name: 'Users', schema: 'app'},
                ],
                ['CREATE TABLE db.app.t (id INT)', {name: 't', schema: 'app'}],
                ['CREATE OR REPLACE TABLE t AS SELECT 1', {name: 't'}],
                ['CREATE INDEX i ON users (id)', null],
                ['SELECT * FROM users', null],
            ] as const;
            for (const [sql, table] of created) {
                const {tokens, rules} = tokenize(sql, 'mysql');
                expect(findCreatedTable(tokens, rules)).toEqual(table);
            }
        });
    });

    describe('createLocalTableChecker', () => {
        it('scopes CTEs to their statement and created tables to the statements after them', () => {
            const sql =
                'WITH c AS (SELECT 1) SELECT * FROM c;\nCREATE TABLE t (n INT);\nSELECT * FROM c, t';
            const isLocal = checker(sql, 'postgres');
            const last = sql.lastIndexOf('SELECT');
            expect(isLocal({name: 'c'}, sql.indexOf('FROM c'))).toBe(true);
            expect(isLocal({name: 'c', schema: 's'}, sql.indexOf('FROM c'))).toBe(false);
            expect(isLocal({name: 'c'}, last)).toBe(false);
            expect(isLocal({name: 'T'}, last)).toBe(true);
            expect(isLocal({name: 't'}, 0)).toBe(false);
        });

        it('finds the statement of an offset among many', () => {
            const parts = Array.from({length: 50}, (_, i) => `WITH c${i} AS (SELECT 1) SELECT 1`);
            const sql = parts.join(';\n');
            const isLocal = checker(sql, 'postgres');
            const at = sql.indexOf('WITH c37');
            expect(isLocal({name: 'c37'}, at + 5)).toBe(true);
            expect(isLocal({name: 'c36'}, at + 5)).toBe(false);
            expect(isLocal({name: 'c49'}, sql.length - 1)).toBe(true);
        });

        it('treats inherited CTE names as local everywhere', () => {
            expect(checker('SELECT * FROM c', 'postgres', ['C'])({name: 'c'}, 14)).toBe(true);
        });
    });
});
