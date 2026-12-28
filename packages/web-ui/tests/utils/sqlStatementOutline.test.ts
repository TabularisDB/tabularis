import {describe, expect, it} from 'vitest';
import {splitBatches} from '@/utils/sqlSplitter';
import {
    buildStatementOutline,
    filterStatementOutline,
    findCurrentOutlineIndex,
    STATEMENT_PREVIEW_LENGTH,
} from '@/utils/sqlStatementOutline';

const outline = (source: string, dialect = 'postgres') =>
    buildStatementOutline(source, splitBatches(source, dialect), dialect);

describe('sqlStatementOutline', () => {
    describe('buildStatementOutline', () => {
        it('lists one entry per statement with its line and a preview', () => {
            const entries = outline('SELECT 1;\n\nSELECT 2;\nSELECT 3;');
            expect(entries.map(({line, preview}) => [line, preview])).toEqual([
                [1, 'SELECT 1'],
                [3, 'SELECT 2'],
                [4, 'SELECT 3'],
            ]);
        });

        it('puts a multiline statement on one preview line, numbered by its first code line', () => {
            const entries = outline('SELECT 1;\n\n-- header\nSELECT\n  id,\n  name\nFROM users;');
            expect(entries).toHaveLength(2);
            expect(entries[1]).toMatchObject({line: 4, preview: 'SELECT id, name FROM users'});
        });

        it('keeps repeated statements as separate entries with distinct ids', () => {
            const entries = outline('SELECT 1;\nSELECT 1;\nSELECT 1;');
            expect(entries.map(({preview}) => preview)).toEqual([
                'SELECT 1',
                'SELECT 1',
                'SELECT 1',
            ]);
            expect(entries.map(({line}) => line)).toEqual([1, 2, 3]);
            expect(new Set(entries.map(({id}) => id)).size).toBe(3);
        });

        it('points the offset at the first code character, not at a leading comment', () => {
            const source = '/* note */\nSELECT 1;';
            const [entry] = outline(source);
            expect(source.slice(entry.offset)).toBe('SELECT 1;');
            expect(entry.start).toBeLessThan(entry.offset);
        });

        it('counts CRLF and bare CR line breaks as one line each', () => {
            expect(outline('SELECT 1;\r\nSELECT 2;\rSELECT 3;').map(({line}) => line)).toEqual([
                1, 2, 3,
            ]);
        });

        it('has no entries for an empty or comment-only script', () => {
            expect(outline('')).toEqual([]);
            expect(outline('   \n\n')).toEqual([]);
            expect(outline('-- nothing to run\n/* still nothing */\n')).toEqual([]);
        });

        it('truncates a long statement', () => {
            const [entry] = outline(`SELECT '${'x'.repeat(500)}';`);
            expect(entry.preview.length).toBe(STATEMENT_PREVIEW_LENGTH + 1);
            expect(entry.preview.endsWith('…')).toBe(true);
        });

        it('keeps a delimiter inside a quoted string within its statement', () => {
            const entries = outline("SELECT 'a;b';\nSELECT 2;", 'mysql');
            expect(entries.map(({preview}) => preview)).toEqual(["SELECT 'a;b'", 'SELECT 2']);
        });

        it('follows the dialect: a custom delimiter block is one entry in MySQL', () => {
            const source =
                'DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END//\nDELIMITER ;\nSELECT 3;';
            const entries = outline(source, 'mysql');
            expect(entries.map(({preview}) => preview.slice(0, 16))).toEqual([
                'CREATE PROCEDURE',
                'SELECT 3',
            ]);
        });

        it('splits T-SQL on GO only, so a batch stays one entry', () => {
            const source = 'DECLARE @a int;\nSELECT @a;\nGO\nSELECT 2;';
            const entries = outline(source, 'mssql');
            expect(entries.map(({line}) => line)).toEqual([1, 4]);
        });

        it('treats # as a comment only where the dialect does', () => {
            expect(outline('# note\nSELECT 1;', 'mysql')[0]).toMatchObject({line: 2});
            expect(outline('# note\nSELECT 1;', 'postgres')[0]).toMatchObject({line: 1});
        });

        it('skips a nested block comment whole where the dialect nests them', () => {
            const source = '/* outer /* inner */ rest */ SELECT 1;';
            const [entry] = outline(source, 'postgres');
            expect(entry.preview).toBe('SELECT 1');
            expect(source.slice(entry.offset)).toBe('SELECT 1;');
            // MySQL does not nest: the first */ closes the comment.
            expect(outline('/* a /* b */ SELECT 1;', 'mysql')[0].preview).toBe('SELECT 1');
        });

        it("keeps MySQL's executable /*! */ comment as a statement", () => {
            const source = '/*!40101 SET @a=1 */;\n/* plain */ SELECT 2;';
            const entries = outline(source, 'mysql');
            expect(entries.map(({preview}) => preview)).toEqual([
                '/*!40101 SET @a=1 */',
                'SELECT 2',
            ]);
            expect(entries[0].offset).toBe(0);
        });
    });

    describe('filterStatementOutline', () => {
        const entries = outline(
            'SELECT * FROM users;\nDELETE FROM orders;\nSELECT id FROM Users WHERE id = 1;',
        );

        it('returns everything for a blank query', () => {
            expect(filterStatementOutline(entries, '')).toBe(entries);
            expect(filterStatementOutline(entries, '   ')).toBe(entries);
        });

        it('matches case-insensitively on the preview', () => {
            expect(filterStatementOutline(entries, 'users').map(({line}) => line)).toEqual([1, 3]);
        });

        it('needs every word, in any order', () => {
            expect(filterStatementOutline(entries, 'where select').map(({line}) => line)).toEqual([
                3,
            ]);
        });

        it('returns nothing when no preview matches', () => {
            expect(filterStatementOutline(entries, 'truncate')).toEqual([]);
        });
    });

    describe('findCurrentOutlineIndex', () => {
        const source = '-- first\nSELECT 1;\n\nSELECT 2;\n\nSELECT 3;';
        const entries = outline(source);
        const at = (text: string, delta = 0) => source.indexOf(text) + delta;

        it('is -1 without entries', () => {
            expect(findCurrentOutlineIndex([], 0)).toBe(-1);
        });

        it('resolves a caret inside a statement', () => {
            expect(findCurrentOutlineIndex(entries, at('SELECT 2', 3))).toBe(1);
        });

        it('keeps a caret in a leading comment with its statement', () => {
            expect(findCurrentOutlineIndex(entries, 2)).toBe(0);
        });

        it('gives a caret between statements to the one before', () => {
            expect(findCurrentOutlineIndex(entries, at('SELECT 2', -1))).toBe(0);
            expect(findCurrentOutlineIndex(entries, source.length)).toBe(2);
        });
    });
});
