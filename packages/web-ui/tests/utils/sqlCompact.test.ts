import {describe, expect, it} from 'vitest';

import {compactSql} from '@/utils/sqlCompact';
import {resolveSqlSyntax} from '@/utils/sqlSyntax';

describe('sqlCompact', () => {
    describe('compactSql', () => {
        it('should compact the example from the issue', () => {
            const sql = [
                'SELECT id,',
                '       name -- display name',
                'FROM   users',
                "WHERE  note = 'a   b';",
            ].join('\n');

            expect(compactSql(sql, 'postgres')).toBe(
                "SELECT id, name /* display name */ FROM users WHERE note = 'a   b';",
            );
        });

        it('should collapse whitespace runs, tabs and CRLF line breaks to one space', () => {
            expect(compactSql('\r\n  SELECT\t\ta ,\r\n\r\n  b\r\nFROM t  \r\n', 'postgres')).toBe(
                'SELECT a , b FROM t',
            );
        });

        it('should return an empty string for blank input', () => {
            expect(compactSql('', 'postgres')).toBe('');
            expect(compactSql(' \n\t ', 'postgres')).toBe('');
        });

        it('should leave single-line SQL unchanged', () => {
            const sql = "SELECT a, 'x' FROM t WHERE b = 1;";
            expect(compactSql(sql, 'postgres')).toBe(sql);
        });

        describe('strings and quoted identifiers', () => {
            it('should keep whitespace and line breaks inside string literals', () => {
                const sql = "SELECT 'a  \n  b', 'it''s   here'\nFROM t";
                expect(compactSql(sql, 'postgres')).toBe(
                    "SELECT 'a  \n  b', 'it''s   here' FROM t",
                );
            });

            it('should keep a line comment marker inside a string as text', () => {
                expect(compactSql("SELECT '--  not a comment'\nFROM t", 'postgres')).toBe(
                    "SELECT '--  not a comment' FROM t",
                );
            });

            it('should keep whitespace inside double-quoted identifiers', () => {
                expect(compactSql('SELECT "first   name"\nFROM t', 'postgres')).toBe(
                    'SELECT "first   name" FROM t',
                );
            });

            it('should keep PostgreSQL E-strings with backslash escapes intact', () => {
                expect(compactSql("SELECT E'a\\'  b'\n, 1", 'postgres')).toBe(
                    "SELECT E'a\\'  b' , 1",
                );
            });

            it('should keep dollar-quoted bodies exactly as written', () => {
                const body = '$fn$\n  SELECT  1; -- inside\n$fn$';
                const sql = `CREATE FUNCTION f() RETURNS int AS ${body}\nLANGUAGE sql;`;
                expect(compactSql(sql, 'postgres')).toBe(
                    `CREATE FUNCTION f() RETURNS int AS ${body} LANGUAGE sql;`,
                );
            });
        });

        describe('dialect quoting', () => {
            it('should read MySQL backslash escapes and backtick identifiers', () => {
                const sql = "SELECT 'a\\'  b', \"x  y\", `col  name`\nFROM t";
                expect(compactSql(sql, 'mysql')).toBe(
                    "SELECT 'a\\'  b', \"x  y\", `col  name` FROM t",
                );
            });

            it('should keep SQL Server bracket identifiers', () => {
                expect(compactSql('SELECT [first   name]\nFROM [my  table]', 'mssql')).toBe(
                    'SELECT [first   name] FROM [my  table]',
                );
            });

            it('should keep SQLite backtick and bracket identifiers', () => {
                expect(compactSql('SELECT `a  b`, [c  d]\nFROM t', 'sqlite')).toBe(
                    'SELECT `a  b`, [c  d] FROM t',
                );
            });

            it('should keep Oracle q-quoted strings', () => {
                expect(compactSql("SELECT q'[it's   here]'\nFROM dual", 'oracle')).toBe(
                    "SELECT q'[it's   here]' FROM dual",
                );
            });

            it('should use the quoting of a resolved syntax', () => {
                const syntax = resolveSqlSyntax({sql_dialect: 'mysql'});
                expect(compactSql('SELECT `a  b`\nFROM t', syntax)).toBe('SELECT `a  b` FROM t');
            });

            it('should fall back to generic quoting without a dialect', () => {
                expect(compactSql('SELECT \'a  b\',\n  "c  d"', undefined)).toBe(
                    'SELECT \'a  b\', "c  d"',
                );
                expect(compactSql('SELECT \'a  b\',\n  "c  d"', 'unknown-driver')).toBe(
                    'SELECT \'a  b\', "c  d"',
                );
            });
        });

        describe('comments', () => {
            it('should turn a line comment into a block comment so code after it still runs', () => {
                expect(compactSql('SELECT 1 -- one\n, 2 -- two\nFROM t', 'postgres')).toBe(
                    'SELECT 1 /* one */ , 2 /* two */ FROM t',
                );
            });

            it('should separate a converted comment from the code around it', () => {
                expect(compactSql('SELECT *-- all\nFROM t', 'postgres')).toBe(
                    'SELECT * /* all */ FROM t',
                );
            });

            it('should convert a line comment at the very end without a line break', () => {
                expect(compactSql('SELECT 1 -- done', 'postgres')).toBe('SELECT 1 /* done */');
            });

            it('should break a closing marker inside the comment text', () => {
                const compacted = compactSql('SELECT 1 -- a */ b\n, 2', 'postgres');
                expect(compacted).toBe('SELECT 1 /* a * / b */ , 2');
            });

            it('should break an opening marker so nested block comments cannot swallow code', () => {
                expect(compactSql('SELECT 1 -- see /* note\n, 2', 'postgres')).toBe(
                    'SELECT 1 /* see / * note */ , 2',
                );
                expect(compactSql('SELECT 1 -- /*/\n, 2', 'mssql')).toBe(
                    'SELECT 1 /* / * / */ , 2',
                );
            });

            it('should not turn a comment into a MySQL executable comment or a hint', () => {
                expect(compactSql('SELECT 1 -- !50001 x\n, 2', 'mysql')).toBe(
                    'SELECT 1 /* !50001 x */ , 2',
                );
                expect(compactSql('SELECT 1 -- + FULL(t)\n, 2', 'postgres')).toBe(
                    'SELECT 1 /* + FULL(t) */ , 2',
                );
            });

            it('should drop a line comment that has no text', () => {
                expect(compactSql('SELECT 1 --\n, 2 --   \nFROM t', 'postgres')).toBe(
                    'SELECT 1 , 2 FROM t',
                );
            });

            it('should convert MySQL hash comments', () => {
                expect(compactSql('SELECT 1 # first\n, 2', 'mysql')).toBe(
                    'SELECT 1 /* first */ , 2',
                );
            });

            it('should read MySQL -- without a following space as subtraction', () => {
                expect(compactSql('SELECT 1--1\n, 2', 'mysql')).toBe('SELECT 1--1 , 2');
            });

            it('should collapse whitespace inside block comments', () => {
                expect(compactSql('SELECT /* a\n   b */ 1', 'postgres')).toBe('SELECT /* a b */ 1');
            });

            it('should keep MySQL and MariaDB executable comments as written', () => {
                expect(compactSql("SELECT /*!50001 'a  b' */\n1", 'mysql')).toBe(
                    "SELECT /*!50001 'a  b' */ 1",
                );
                expect(compactSql("SELECT /*M! 'a  b' */\n1", 'mysql')).toBe(
                    "SELECT /*M! 'a  b' */ 1",
                );
            });
        });

        describe('batch separators', () => {
            it('should keep GO on its own line', () => {
                expect(compactSql('SELECT 1\nFROM t\nGO\nSELECT 2\nGO', 'mssql')).toBe(
                    'SELECT 1 FROM t\nGO\nSELECT 2\nGO',
                );
            });

            it("should keep Oracle's slash on its own line", () => {
                const sql = 'BEGIN\n  NULL;\nEND;\n/\nSELECT 1\nFROM dual';
                expect(compactSql(sql, 'oracle')).toBe('BEGIN NULL; END;\n/\nSELECT 1 FROM dual');
            });

            it('should keep MySQL DELIMITER directives on their own lines', () => {
                const sql = [
                    'DELIMITER $$',
                    'CREATE PROCEDURE p()',
                    'BEGIN',
                    '  SELECT 1;',
                    'END$$',
                    'DELIMITER ;',
                ].join('\n');
                expect(compactSql(sql, 'mysql')).toBe(
                    'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;',
                );
            });
        });
    });
});
