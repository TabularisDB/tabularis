import {describe, it, expect} from 'vitest';
import {
    findNextStatementStart,
    findStatementAtOffset,
    optionsFor,
    splitBatches,
    splitStatements,
} from '@/utils/sqlSplitter';

describe('findStatementAtOffset', () => {
    // "SELECT 1; SELECT 2; SELECT 3"
    //  0        9         19
    const sql = 'SELECT 1; SELECT 2; SELECT 3';
    const statements = splitStatements(sql, 'generic');

    it('splits into the three expected statements with the expected ranges', () => {
        expect(statements).toHaveLength(3);
        expect(statements[0].range).toEqual({start: 0, end: 8});
        expect(statements[1].range).toEqual({start: 10, end: 18});
        expect(statements[2].range).toEqual({start: 20, end: 28});
    });

    it('resolves an offset at the very start of a statement', () => {
        expect(findStatementAtOffset(statements, 0)).toBe(statements[0]);
    });

    it('resolves an offset in the middle of a statement', () => {
        expect(findStatementAtOffset(statements, 4)).toBe(statements[0]);
    });

    it('resolves an offset at the end of a statement (before its delimiter)', () => {
        expect(findStatementAtOffset(statements, 8)).toBe(statements[0]);
    });

    it('resolves an offset in the gap between two statements to the preceding one', () => {
        // offset 9 sits on the space between "SELECT 1;" and "SELECT 2"
        expect(findStatementAtOffset(statements, 9)).toBe(statements[0]);
    });

    it('resolves an offset at the start of the next statement to that statement', () => {
        expect(findStatementAtOffset(statements, 10)).toBe(statements[1]);
    });

    it('resolves an offset after the last statement (trailing whitespace/EOF) to the last statement', () => {
        expect(findStatementAtOffset(statements, 28)).toBe(statements[2]);
        expect(findStatementAtOffset(statements, 100)).toBe(statements[2]);
    });

    it('resolves an offset before the first statement (leading whitespace/comment) to the first statement', () => {
        const leading = splitStatements('   SELECT 1', 'generic');
        expect(leading[0].range.start).toBe(3);
        expect(findStatementAtOffset(leading, 0)).toBe(leading[0]);
        expect(findStatementAtOffset(leading, 2)).toBe(leading[0]);
    });

    it('resolves an offset in blank lines above a multi-statement buffer to the first statement', () => {
        const leadingBlank = splitStatements('\n\nSELECT 1; SELECT 2', 'generic');
        expect(leadingBlank).toHaveLength(2);
        // The offsets below must sit strictly before the first statement, or this
        // test would pass against the old undefined-returning implementation too.
        expect(leadingBlank[0].range.start).toBe(2);
        expect(findStatementAtOffset(leadingBlank, 0)).toBe(leadingBlank[0]);
        expect(findStatementAtOffset(leadingBlank, 1)).toBe(leadingBlank[0]);
    });

    it('returns undefined for an empty statement list', () => {
        expect(findStatementAtOffset([], 0)).toBeUndefined();
    });

    it('always resolves to the single statement in a one-statement file, for any in-range offset', () => {
        const single = splitStatements('SELECT 1', 'generic');
        expect(findStatementAtOffset(single, 0)).toBe(single[0]);
        expect(findStatementAtOffset(single, 5)).toBe(single[0]);
        expect(findStatementAtOffset(single, 8)).toBe(single[0]);
        expect(findStatementAtOffset(single, 50)).toBe(single[0]);
    });
});

describe('findNextStatementStart', () => {
    const next = (sql: string, offset: number, dialect = 'generic') =>
        findNextStatementStart(sql, splitBatches(sql, dialect), offset, optionsFor(dialect));

    it('moves from a statement to the start of the next one', () => {
        const sql = 'SELECT 1; SELECT 2; SELECT 3';
        expect(next(sql, 0)).toBe(10);
        expect(next(sql, 4)).toBe(10);
        expect(next(sql, 12)).toBe(20);
    });

    it('treats the gap after a statement as part of it, like run statement at cursor', () => {
        // offset 9 is the space after "SELECT 1;", which still runs SELECT 1
        expect(next('SELECT 1; SELECT 2', 9)).toBe(10);
    });

    it('skips a line comment between statements', () => {
        const sql = 'SELECT 1;\n-- the next one\nSELECT 2';
        expect(next(sql, 0)).toBe(sql.indexOf('SELECT 2'));
    });

    it('skips blank lines and block comments between statements', () => {
        const sql = 'SELECT 1;\n\n/* a */\n\n/* b */ SELECT 2';
        expect(next(sql, 0)).toBe(sql.indexOf('SELECT 2'));
    });

    it('skips # comments only in dialects that lex them as comments', () => {
        const sql = 'SELECT 1;\n# note\nSELECT 2';
        expect(next(sql, 0, 'mysql')).toBe(sql.indexOf('SELECT 2'));
    });

    it('moves from leading comments above the first statement to the second statement', () => {
        const sql = '-- header\nSELECT 1;\nSELECT 2';
        expect(next(sql, 0)).toBe(sql.indexOf('SELECT 2'));
    });

    it('steps over whole GO batches on T-SQL, matching what a statement run executes', () => {
        const sql = 'DECLARE @a INT = 1;\nSELECT @a;\nGO\nSELECT 2';
        expect(next(sql, 0, 'mssql')).toBe(sql.indexOf('SELECT 2'));
    });

    it('returns undefined on the last statement, so the cursor stays put', () => {
        const sql = 'SELECT 1; SELECT 2';
        expect(next(sql, 12)).toBeUndefined();
        expect(next(sql, 100)).toBeUndefined();
        expect(next('SELECT 1;\n-- trailing comment\n', 0)).toBeUndefined();
    });

    it('returns undefined for an empty buffer', () => {
        expect(next('', 0)).toBeUndefined();
        expect(next('   \n-- only a comment\n', 0)).toBeUndefined();
    });
});
