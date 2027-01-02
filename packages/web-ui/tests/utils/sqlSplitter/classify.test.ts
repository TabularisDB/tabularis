import {describe, it, expect} from 'vitest';
import {
    isSelect,
    returnsResultSet,
    isExplainable,
    stripLeadingComments,
    splitStatements,
} from '@/utils/sqlSplitter';
import {leadingKeyword} from '@/utils/sqlSplitter/classify';

describe('stripLeadingComments', () => {
    it('strips line comments', () => {
        expect(stripLeadingComments('-- comment\nSELECT 1')).toBe('SELECT 1');
        expect(stripLeadingComments('-- a\n-- b\nSELECT 1')).toBe('SELECT 1');
    });

    it('strips block comments', () => {
        expect(stripLeadingComments('/* x */ SELECT 1')).toBe('SELECT 1');
        expect(stripLeadingComments('/* a */ /* b */ SELECT 1')).toBe('SELECT 1');
    });

    it('handles mixed comments and whitespace', () => {
        expect(stripLeadingComments('  -- a\n /* b */\n\tSELECT 1')).toBe('SELECT 1');
    });

    it('returns empty string for a comment-only input', () => {
        expect(stripLeadingComments('-- only comment')).toBe('');
        expect(stripLeadingComments('/* never closes')).toBe('');
        expect(stripLeadingComments('/*/ SELECT 1')).toBe('');
    });
});

describe('nested block comments', () => {
    it('closes at the first */ by default (MySQL, SQLite, Oracle)', () => {
        expect(stripLeadingComments('/* outer /* inner */ SELECT 1')).toBe('SELECT 1');
        expect(stripLeadingComments('/* outer /* inner */ still outer */ SELECT 1')).toBe(
            'still outer */ SELECT 1',
        );
        expect(leadingKeyword('/* outer /* inner */ still outer */ SELECT 1')).toBe('STILL');
    });

    it('tracks nesting depth when nestedBlockComments is enabled', () => {
        const opts = {nestedBlockComments: true};
        expect(stripLeadingComments('/* outer /* inner */ still outer */ SELECT 1', opts)).toBe(
            'SELECT 1',
        );
        expect(stripLeadingComments('/**/ SELECT 1', opts)).toBe('SELECT 1');
        expect(stripLeadingComments('/***/ SELECT 1', opts)).toBe('SELECT 1');
        expect(stripLeadingComments('/*/**/*/ SELECT 1', opts)).toBe('SELECT 1');
        expect(stripLeadingComments('/*/***/ SELECT 1', opts)).toBe('');
        expect(stripLeadingComments('/*/***/ SELECT 1')).toBe('SELECT 1');
        expect(stripLeadingComments('/*/*/ SELECT 1', opts)).toBe('');
        expect(stripLeadingComments('/*/*/ SELECT 1')).toBe('SELECT 1');
        expect(stripLeadingComments('/* outer /* inner */ SELECT 1', opts)).toBe('');
        expect(stripLeadingComments('/*/*/*/ SELECT 1', opts)).toBe('');
        expect(
            stripLeadingComments('/* a /* b */ c */ # d\nSELECT 1', {
                hashComments: true,
                nestedBlockComments: true,
            }),
        ).toBe('SELECT 1');
        expect(leadingKeyword('( /* a /* b */ c */ SELECT 1 )', opts)).toBe('SELECT');
        expect(isSelect('/* outer /* inner */ still outer */ SELECT 1', opts)).toBe(true);
        expect(returnsResultSet('/* outer /* inner */ still outer */ SELECT 1', opts)).toBe(true);
        expect(isExplainable('/* outer /* inner */ still outer */ DELETE FROM t', opts)).toBe(true);
    });

    it('classifies PostgreSQL and MSSQL statements behind nested block comments', () => {
        for (const dialect of ['postgres', 'mssql'] as const) {
            const [selectStmt] = splitStatements(
                '/* outer /* inner */ still outer */ SELECT * FROM t',
                dialect,
            );
            expect(selectStmt.isSelect).toBe(true);
            expect(selectStmt.returnsResultSet).toBe(true);
            expect(selectStmt.isExplainable).toBe(true);

            const [deleteStmt] = splitStatements(
                '/* outer /* inner */ still outer */ DELETE FROM t',
                dialect,
            );
            expect(deleteStmt.isSelect).toBe(false);
            expect(deleteStmt.returnsResultSet).toBe(false);
            expect(deleteStmt.isExplainable).toBe(true);
        }
    });

    it('keeps non-nested block comment classification for MySQL', () => {
        const [stmt] = splitStatements('/* outer /* inner */ SELECT * FROM t', 'mysql');
        expect(stmt.isSelect).toBe(true);
        expect(stmt.returnsResultSet).toBe(true);
        expect(stmt.isExplainable).toBe(true);
    });
});

describe('hash comments', () => {
    it('keeps a leading # by default (PostgreSQL operator, Oracle identifier char)', () => {
        expect(stripLeadingComments('# note\nSELECT 1')).toBe('# note\nSELECT 1');
        expect(leadingKeyword('# note\nSELECT 1')).toBe('');
    });

    it('strips leading # lines when the dialect has hash comments', () => {
        const opts = {hashComments: true};
        expect(stripLeadingComments('# note\nSELECT 1', opts)).toBe('SELECT 1');
        expect(stripLeadingComments('#a\n -- b\n/* c */ #d\nSELECT 1', opts)).toBe('SELECT 1');
        expect(stripLeadingComments('# only a comment', opts)).toBe('');
        expect(leadingKeyword('# note\n(SELECT 1)', opts)).toBe('SELECT');
    });

    it('only strips # at the start of the statement', () => {
        expect(stripLeadingComments('SELECT 1 # tail', {hashComments: true})).toBe(
            'SELECT 1 # tail',
        );
    });

    it('classifies MySQL statements behind a # comment', () => {
        const [stmt] = splitStatements('# header\nSELECT * FROM t', 'mysql');
        expect(stmt.isSelect).toBe(true);
        expect(stmt.returnsResultSet).toBe(true);
        expect(stmt.isExplainable).toBe(true);
    });

    it('does not treat # as a comment for PostgreSQL', () => {
        // `#` is PostgreSQL's bitwise XOR; a statement cannot start with it.
        const [stmt] = splitStatements('# header\nSELECT * FROM t', 'postgres');
        expect(stmt.isSelect).toBe(false);
        const [xor] = splitStatements('SELECT 5 # 3', 'postgres');
        expect(xor.isSelect).toBe(true);
        expect(xor.text).toBe('SELECT 5 # 3');
    });
});

describe('isSelect', () => {
    it('detects bare SELECT', () => {
        expect(isSelect('SELECT 1')).toBe(true);
        expect(isSelect('  select * from t')).toBe(true);
    });

    it('detects SELECT after leading comments', () => {
        expect(isSelect('-- header\nSELECT 1')).toBe(true);
        expect(isSelect('/* x */ select 1')).toBe(true);
    });

    it('rejects words that merely start with SELECT', () => {
        expect(isSelect('SELECTIVE 1')).toBe(false);
    });

    it('peels leading parentheses so parenthesised SELECTs still classify', () => {
        expect(isSelect('(SELECT 1)')).toBe(true);
        expect(isSelect('((SELECT 1))')).toBe(true);
        expect(isSelect('-- header\n ( SELECT 1 )')).toBe(true);
    });

    it('peels interleaved parens and comments', () => {
        // `(` then a comment inside the parens: previously stripLeadingComments
        // saw `(` first and stopped, so the inner comment leaked into the
        // keyword match. The fixed-point loop now keeps stripping until both
        // sides give up.
        expect(isSelect('( /* note */ SELECT 1 )')).toBe(true);
        expect(isSelect('(\n-- comment\nSELECT 1\n)')).toBe(true);
        expect(isSelect('(\n-- comment\n(SELECT 1)\n)')).toBe(true);
        expect(isSelect('/* a */ ( /* b */ ( SELECT 1 ) )')).toBe(true);
    });

    it('rejects non-SELECT statements', () => {
        expect(isSelect('INSERT INTO t VALUES (1)')).toBe(false);
        expect(isSelect('CREATE TABLE t (id INT)')).toBe(false);
    });
});

describe('returnsResultSet', () => {
    it('returns true for result-set producing keywords', () => {
        expect(returnsResultSet('SELECT 1')).toBe(true);
        expect(returnsResultSet('WITH cte AS (SELECT 1) SELECT * FROM cte')).toBe(true);
        expect(returnsResultSet('SHOW TABLES')).toBe(true);
        expect(returnsResultSet('EXPLAIN SELECT 1')).toBe(true);
        expect(returnsResultSet('DESCRIBE users')).toBe(true);
        expect(returnsResultSet('DESC users')).toBe(true);
        expect(returnsResultSet('VALUES (1)')).toBe(true);
        expect(returnsResultSet('TABLE users')).toBe(true);
        expect(returnsResultSet('PRAGMA foreign_keys')).toBe(true);
        expect(returnsResultSet('CALL proc()')).toBe(true);
    });

    it('returns true for statements that return rows outside SELECT', () => {
        expect(returnsResultSet('CHECK TABLE orders')).toBe(true);
        expect(returnsResultSet('ANALYZE TABLE orders')).toBe(true);
        expect(returnsResultSet('OPTIMIZE TABLE orders')).toBe(true);
        expect(returnsResultSet('REPAIR TABLE orders')).toBe(true);
        expect(returnsResultSet('CHECKSUM TABLE orders')).toBe(true);
        expect(returnsResultSet("HELP 'contents'")).toBe(true);
        expect(returnsResultSet('FETCH 10 FROM orders_cursor')).toBe(false);
        expect(returnsResultSet('MOVE 10 IN orders_cursor')).toBe(false);
    });

    it('returns false for DML that does not produce a result set', () => {
        expect(returnsResultSet('INSERT INTO t VALUES (1)')).toBe(false);
        expect(returnsResultSet('UPDATE t SET x = 1')).toBe(false);
        expect(returnsResultSet('DELETE FROM t')).toBe(false);
    });
});

describe('isExplainable', () => {
    it('returns true for DML and CTE', () => {
        expect(isExplainable('SELECT 1')).toBe(true);
        expect(isExplainable('INSERT INTO t VALUES (1)')).toBe(true);
        expect(isExplainable('UPDATE t SET x = 1')).toBe(true);
        expect(isExplainable('DELETE FROM t')).toBe(true);
        expect(isExplainable('REPLACE INTO t VALUES (1)')).toBe(true);
        expect(isExplainable('WITH cte AS (SELECT 1) SELECT * FROM cte')).toBe(true);
        expect(isExplainable('TABLE users')).toBe(true);
        expect(
            isExplainable(
                'MERGE INTO target USING src ON x = y WHEN MATCHED THEN UPDATE SET a = 1',
            ),
        ).toBe(true);
    });

    it('returns false for DDL', () => {
        expect(isExplainable('CREATE TABLE t (id INT)')).toBe(false);
        expect(isExplainable('DROP TABLE t')).toBe(false);
        expect(isExplainable('ALTER TABLE t ADD COLUMN c INT')).toBe(false);
        expect(isExplainable('TRUNCATE TABLE t')).toBe(false);
    });

    it('handles leading comments and whitespace', () => {
        expect(isExplainable('-- BEFORE index: full scan\nSELECT 1')).toBe(true);
        expect(isExplainable('/* x */ SELECT 1')).toBe(true);
        expect(isExplainable('-- setup\nCREATE INDEX i ON t(c)')).toBe(false);
    });
});
