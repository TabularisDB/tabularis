import {describe, it, expect} from 'vitest';
import {splitQueries} from '@/utils/sqlSplitter';

describe('compound statement bodies', () => {
    describe('SQLite CREATE TRIGGER … BEGIN … END', () => {
        it('keeps the trigger body in one statement', () => {
            const trigger =
                'CREATE TRIGGER audit AFTER INSERT ON orders BEGIN\n' +
                '  INSERT INTO log VALUES (new.id);\n' +
                '  UPDATE stats SET n = n + 1;\n' +
                'END';
            expect(splitQueries(`${trigger};\nSELECT 1;`, 'sqlite')).toEqual([trigger, 'SELECT 1']);
        });

        it('accepts TEMP / TEMPORARY and IF NOT EXISTS', () => {
            for (const head of [
                'CREATE TEMP TRIGGER t',
                'CREATE TEMPORARY TRIGGER t',
                'CREATE TRIGGER IF NOT EXISTS t',
            ]) {
                const sql = `${head} AFTER DELETE ON a BEGIN DELETE FROM b; DELETE FROM c; END; SELECT 1`;
                expect(splitQueries(sql, 'sqlite')).toHaveLength(2);
            }
        });

        it('does not close the body at the END of a CASE expression', () => {
            const trigger =
                "CREATE TRIGGER t AFTER UPDATE ON a BEGIN UPDATE b SET s = CASE WHEN new.x THEN 'y' ELSE 'n' END; DELETE FROM c; END";
            expect(splitQueries(`${trigger}; SELECT 1`, 'sqlite')).toEqual([trigger, 'SELECT 1']);
        });

        it('reads new.end and old.end as columns, not the end of the body', () => {
            const trigger =
                'CREATE TRIGGER t AFTER UPDATE ON a BEGIN UPDATE b SET e = new.end; DELETE FROM c WHERE e = old.end; END';
            expect(splitQueries(`${trigger}; SELECT 1`, 'sqlite')).toEqual([trigger, 'SELECT 1']);
        });

        it('ignores END and semicolons inside strings, identifiers and comments', () => {
            const trigger =
                'CREATE TRIGGER t AFTER INSERT ON a BEGIN INSERT INTO log VALUES (\'END;\'); -- END;\n INSERT INTO "end" VALUES (1); END';
            expect(splitQueries(`${trigger}; SELECT 1`, 'sqlite')).toEqual([trigger, 'SELECT 1']);
        });

        it('still splits transactions and other statements on semicolons', () => {
            expect(splitQueries('BEGIN; INSERT INTO a VALUES (1); END;', 'sqlite')).toEqual([
                'BEGIN',
                'INSERT INTO a VALUES (1)',
                'END',
            ]);
            expect(splitQueries('CREATE TABLE "trigger" (id); SELECT 1', 'sqlite')).toHaveLength(2);
        });

        it('is SQLite only', () => {
            const sql =
                'CREATE TRIGGER t AFTER INSERT ON a BEGIN DELETE FROM b; DELETE FROM c; END';
            expect(splitQueries(sql, 'postgres')).toHaveLength(3);
        });
    });

    describe('PostgreSQL BEGIN ATOMIC … END', () => {
        it('keeps a SQL-standard procedure body in one statement', () => {
            const procedure =
                'CREATE PROCEDURE add_two(a int) LANGUAGE SQL\nBEGIN ATOMIC\n  INSERT INTO t VALUES (a);\n  INSERT INTO t VALUES (a + 1);\nEND';
            expect(splitQueries(`${procedure};\nCALL add_two(1);`, 'postgres')).toEqual([
                procedure,
                'CALL add_two(1)',
            ]);
        });

        it('handles CREATE OR REPLACE FUNCTION with CASE expressions', () => {
            const fn =
                "CREATE OR REPLACE FUNCTION label(n int) RETURNS text LANGUAGE SQL BEGIN ATOMIC SELECT CASE WHEN n > 0 THEN 'pos' END; END";
            expect(splitQueries(`${fn}; SELECT label(1)`, 'postgres')).toEqual([
                fn,
                'SELECT label(1)',
            ]);
        });

        it('allows a comment between BEGIN and ATOMIC', () => {
            const fn =
                'CREATE FUNCTION f() RETURNS int LANGUAGE SQL BEGIN /* standard */ ATOMIC SELECT 1; END';
            expect(splitQueries(`${fn}; SELECT 2`, 'postgres')).toEqual([fn, 'SELECT 2']);
        });

        it('still splits plain transactions and columns named begin and atomic', () => {
            expect(splitQueries('BEGIN; SELECT 1; COMMIT;', 'postgres')).toEqual([
                'BEGIN',
                'SELECT 1',
                'COMMIT',
            ]);
            expect(
                splitQueries('CREATE VIEW v AS SELECT begin, atomic FROM t; SELECT 1', 'postgres'),
            ).toHaveLength(2);
        });

        it('reads `begin atomic` outside a routine as a column and its alias (review)', () => {
            const sql = 'CREATE VIEW review_alias AS SELECT begin atomic FROM t;\nSELECT 1;';
            expect(splitQueries(sql, 'postgres')).toEqual([
                'CREATE VIEW review_alias AS SELECT begin atomic FROM t',
                'SELECT 1',
            ]);
            for (const statement of [
                'CREATE TABLE copy AS SELECT begin atomic FROM t',
                'CREATE MATERIALIZED VIEW mv AS SELECT begin atomic FROM t',
                'CREATE OR REPLACE VIEW v AS SELECT begin atomic FROM t',
            ]) {
                expect(splitQueries(`${statement}; SELECT 1`, 'postgres')).toEqual([
                    statement,
                    'SELECT 1',
                ]);
            }
        });

        it('does not open a body for `begin atomic` inside parentheses in a routine', () => {
            const fn =
                'CREATE FUNCTION f() RETURNS int LANGUAGE SQL RETURN (SELECT begin atomic FROM t LIMIT 1)';
            expect(splitQueries(`${fn}; SELECT 1`, 'postgres')).toEqual([fn, 'SELECT 1']);
        });

        it('leaves dollar-quoted bodies to the dollar-quote rule', () => {
            const fn =
                'CREATE FUNCTION f() RETURNS void AS $$ BEGIN PERFORM 1; END; $$ LANGUAGE plpgsql';
            expect(splitQueries(`${fn}; SELECT 1`, 'postgres')).toEqual([fn, 'SELECT 1']);
        });
    });

    describe('MySQL stored program bodies', () => {
        it('keeps a procedure body in one statement without DELIMITER', () => {
            const procedure =
                'CREATE PROCEDURE add_two(IN a INT)\nBEGIN\n  INSERT INTO t VALUES (a);\n  INSERT INTO t VALUES (a + 1);\nEND';
            expect(splitQueries(`${procedure};\nCALL add_two(1);`, 'mysql')).toEqual([
                procedure,
                'CALL add_two(1)',
            ]);
        });

        it('handles triggers, events, functions and DEFINER clauses', () => {
            for (const head of [
                'CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW',
                'CREATE DEFINER=`root`@`localhost` TRIGGER t AFTER UPDATE ON a FOR EACH ROW',
                'CREATE DEFINER = root@localhost PROCEDURE p()',
                'CREATE DEFINER=CURRENT_USER() FUNCTION f() RETURNS INT DETERMINISTIC',
                'CREATE EVENT e ON SCHEDULE EVERY 1 HOUR DO',
                'CREATE OR REPLACE PROCEDURE p()',
            ]) {
                const sql = `${head} BEGIN DELETE FROM b; DELETE FROM c; END; SELECT 1`;
                expect(splitQueries(sql, 'mysql')).toHaveLength(2);
            }
        });

        it('follows nested blocks, labels and flow control', () => {
            const procedure =
                'CREATE PROCEDURE p(n INT) outer_block: BEGIN\n' +
                '  DECLARE i INT DEFAULT 0;\n' +
                '  IF n > 0 THEN SET i = 1; ELSEIF n < 0 THEN SET i = -1; END IF;\n' +
                '  CASE i WHEN 1 THEN SELECT 1; ELSE SELECT 0; END CASE;\n' +
                "  SET @s = CASE WHEN n > 0 THEN 'pos' ELSE 'neg' END;\n" +
                '  WHILE i < n DO SET i = i + 1; END WHILE;\n' +
                '  REPEAT SET i = i - 1; UNTIL i <= 0 END REPEAT;\n' +
                '  l: LOOP LEAVE l; END LOOP l;\n' +
                '  BEGIN DECLARE j INT; SET j = 1; END;\n' +
                'END outer_block';
            expect(splitQueries(`${procedure};\nSELECT 2;`, 'mysql')).toEqual([
                procedure,
                'SELECT 2',
            ]);
        });

        it('reads begin and end as names outside the start of a statement', () => {
            for (const body of [
                'CASE WHEN x THEN BEGIN SELECT 1; END; END CASE; SELECT 2;',
                'SET @end = NOW(); SET @begin = 1; SELECT @end - @begin;',
                'SELECT start, end FROM shifts; SELECT begin FROM shifts;',
                'DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; END; SELECT 1;',
                'IF x THEN SELECT 1; END /* if */ IF; SELECT 2;',
                'SET x = CASE WHEN a THEN CASE WHEN b THEN 1 ELSE 2 END ELSE 3 END;',
                'SELECT CASE WHEN a THEN begin END FROM t;',
                'DECLARE CONTINUE HANDLER FOR SQLEXCEPTION CASE WHEN a THEN SET x = 1; END CASE;',
            ]) {
                const procedure = `CREATE PROCEDURE p() BEGIN ${body} END`;
                expect(splitQueries(`${procedure}; SELECT 3`, 'mysql')).toEqual([
                    procedure,
                    'SELECT 3',
                ]);
            }
        });

        it('reads a definer account named like an object type', () => {
            const procedure =
                'CREATE DEFINER=user@localhost PROCEDURE p() BEGIN SELECT 1; SELECT 2; END';
            expect(splitQueries(`${procedure}; SELECT 3`, 'mysql')).toEqual([
                procedure,
                'SELECT 3',
            ]);
            expect(
                splitQueries('CREATE FUNCTION f() RETURNS INT RETURN @begin; SELECT 1;', 'mysql'),
            ).toEqual(['CREATE FUNCTION f() RETURNS INT RETURN @begin', 'SELECT 1']);
        });

        it('reads handler conditions, defaults and spaced names', () => {
            const cases = [
                // `DEFAULT CASE … END` is an expression, not a CASE statement.
                'CREATE PROCEDURE p() BEGIN DECLARE x INT DEFAULT CASE WHEN TRUE THEN 1 ELSE 0 END; SELECT x; END',
                // A handler's statement starts after all of its conditions.
                "CREATE PROCEDURE p() BEGIN DECLARE EXIT HANDLER FOR SQLSTATE VALUE '23000', 1062, NOT FOUND BEGIN SELECT 1; END; SELECT 2; END",
                'CREATE PROCEDURE p() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET @x = CASE WHEN TRUE THEN 1 ELSE 0 END; SELECT 1; END',
                'CREATE PROCEDURE p() BEGIN DECLARE CONTINUE HANDLER FOR SQLWARNING CASE WHEN TRUE THEN SELECT 1; END CASE; SELECT 2; END',
                // `END--1` subtracts; `--` needs a space to start a comment.
                'CREATE PROCEDURE p() BEGIN SET @x = CASE WHEN TRUE THEN 1 ELSE 0 END--1; IF @x THEN SET @x = 0; END IF; END',
                'CREATE PROCEDURE p() BEGIN SELECT t . end FROM (SELECT 1 AS `end`) AS t; END',
            ];
            for (const procedure of cases) {
                expect(splitQueries(`${procedure}; SELECT 3`, 'mysql')).toEqual([
                    procedure,
                    'SELECT 3',
                ]);
            }
        });

        it('reads a keyword after a comment that ends with a period', () => {
            const cases = [
                'CREATE PROCEDURE p()\nBEGIN\n  -- Inner block.\n  BEGIN\n    SELECT 1;\n  END;\n  SELECT 2;\nEND',
                'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\n  # Done.\nEND',
                'CREATE PROCEDURE p() -- Does things.\nBEGIN\n  SELECT 1;\n  SELECT 2;\nEND',
                'CREATE PROCEDURE p() BEGIN DECLARE EXIT HANDLER FOR `my_cond` BEGIN SELECT 1; END; SELECT 2; END',
                'CREATE PROCEDURE p() BEGIN SELECT t.`a` FROM t; IF 1 THEN BEGIN SELECT 1; END; END IF; END',
                'CREATE PROCEDURE p() BEGIN /*!50000 SELECT 1 */; SELECT 2; END',
                'CREATE PROCEDURE p(x INT) BEGIN IF x > 1. THEN BEGIN SELECT 1; END; END IF; SELECT 2; END',
                'CREATE PROCEDURE p() BEGIN SET @x = CASE WHEN TRUE THEN 1. ELSE 0. END; SELECT 2; END',
            ];
            for (const procedure of cases) {
                expect(splitQueries(`${procedure};\nSELECT 3`, 'mysql')).toEqual([
                    procedure,
                    'SELECT 3',
                ]);
            }
            const trigger =
                'CREATE TRIGGER t AFTER INSERT ON x -- Log it.\nBEGIN\n  INSERT INTO l VALUES (1);\n  -- Done.\nEND';
            expect(splitQueries(`${trigger};\nSELECT 3`, 'sqlite')).toEqual([trigger, 'SELECT 3']);
            const fn =
                'CREATE FUNCTION f() RETURNS int LANGUAGE sql\n-- Body.\nBEGIN ATOMIC\n  SELECT 1;\n  SELECT 2;\nEND';
            expect(splitQueries(`${fn};\nSELECT 3`, 'postgres')).toEqual([fn, 'SELECT 3']);
        });

        it('reads a parameter named begin in a function without a body block', () => {
            expect(
                splitQueries(
                    'CREATE FUNCTION f(begin INT) RETURNS INT DETERMINISTIC RETURN begin; SELECT 1;',
                    'mysql',
                ),
            ).toEqual([
                'CREATE FUNCTION f(begin INT) RETURNS INT DETERMINISTIC RETURN begin',
                'SELECT 1',
            ]);
            expect(
                splitQueries(
                    'CREATE FUNCTION f(begin INT) RETURNS INT RETURN 1 + begin; SELECT 1;',
                    'mysql',
                ),
            ).toEqual(['CREATE FUNCTION f(begin INT) RETURNS INT RETURN 1 + begin', 'SELECT 1']);
            expect(
                splitQueries(
                    'CREATE FUNCTION f(begin INT) RETURNS INT RETURN 1 + begin / 2; SELECT 1;',
                    'mysql',
                ),
            ).toEqual([
                'CREATE FUNCTION f(begin INT) RETURNS INT RETURN 1 + begin / 2',
                'SELECT 1',
            ]);
        });

        it.each<[string, string]>([
            [
                'CREATE PROCEDURE shifts_between(IN begin DATE, IN finish DATE) SELECT id, day FROM shifts WHERE day BETWEEN begin AND finish',
                'DELETE FROM scratch',
            ],
            [
                'CREATE FUNCTION r2_in_range(d DATE, begin DATE, finish DATE) RETURNS BOOLEAN DETERMINISTIC RETURN d BETWEEN begin AND finish',
                "SELECT id, day FROM shifts WHERE r2_in_range(day, '2026-01-01', '2026-01-31')",
            ],
            [
                'CREATE PROCEDURE open_spans() SELECT id, begin FROM spans WHERE finish IS NULL',
                'CALL open_spans()',
            ],
            [
                "CREATE EVENT close_spans ON SCHEDULE AT '2030-01-01 00:00:00' DO UPDATE spans SET finish = CURRENT_DATE WHERE begin IS NOT NULL AND finish IS NULL",
                'SELECT id, begin, finish FROM spans',
            ],
            [
                'CREATE TRIGGER shifts_ad AFTER DELETE ON shifts FOR EACH ROW DELETE FROM spans WHERE begin IS NULL',
                'SELECT id, begin, finish FROM spans',
            ],
        ])(
            'splits single-statement stored programs that use an identifier named begin before a word (#2252): %s',
            (first, second) => {
                expect(splitQueries(`${first};\n${second};`, 'mysql')).toEqual([first, second]);
            },
        );

        it.each([
            "CREATE OR REPLACE DEFINER = root@localhost AGGREGATE FUNCTION my_agg(x INT) RETURNS DOUBLE PRECISION COMMENT 'sum' NOT DETERMINISTIC READS SQL DATA SQL SECURITY INVOKER BEGIN SELECT 1; RETURN 1.0; END",
            'CREATE FUNCTION f(x INT) RETURNS VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci LANGUAGE SQL CONTAINS SQL BEGIN RETURN x; END',
            "CREATE FUNCTION f_quoted_cs(x INT) RETURNS CHAR(10) CHARSET 'utf8mb4' BEGIN RETURN x; END",
            'CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW FOLLOWS other_t BEGIN DELETE FROM b; DELETE FROM c; END',
            'CREATE TRIGGER t2 AFTER INSERT ON a FOR EACH ROW PRECEDES `other_t` BEGIN DELETE FROM b; DELETE FROM c; END',
            'CREATE TRIGGER t3 AFTER INSERT ON a FOR EACH ROW FOLLOWS begin BEGIN DELETE FROM b; DELETE FROM c; END',
            "CREATE PROCEDURE p() COMMENT 'lbl' begin: BEGIN SELECT 1; SELECT 2; END begin",
            'CREATE PROCEDURE p2() `outer_lbl`: BEGIN SELECT 1; SELECT 2; END `outer_lbl`',
            'CREATE EVENT e ON SCHEDULE EVERY 1 HOUR ON COMPLETION NOT PRESERVE ENABLE DO BEGIN DELETE FROM a; DELETE FROM b; END',
            "CREATE DEFINER = 'root' PROCEDURE p() BEGIN SELECT 1; SELECT 2; END",
            'CREATE DEFINER = `root` TRIGGER t AFTER INSERT ON a FOR EACH ROW BEGIN DELETE FROM b; DELETE FROM c; END',
            "CREATE DEFINER = 'root' FUNCTION f() RETURNS INT BEGIN SELECT 1; RETURN 1; END",
            "CREATE DEFINER = 'root' EVENT e ON SCHEDULE EVERY 1 HOUR DO BEGIN DELETE FROM a; DELETE FROM b; END",
            'CREATE DEFINER = root PROCEDURE p() BEGIN SELECT 1; SELECT 2; END',
            "CREATE FUNCTION f_char_set(x INT) RETURNS VARCHAR(20) CHAR SET utf8mb4 BEGIN SELECT 1; RETURN 'a'; END",
            "CREATE FUNCTION f_char_set_quoted(x INT) RETURNS VARCHAR(20) CHAR SET 'utf8mb4' BEGIN SELECT 1; RETURN 'a'; END",
            "CREATE FUNCTION f_bare_char_set() RETURNS CHAR SET utf8mb4 BEGIN SELECT 1; RETURN 'a'; END",
            'CREATE FUNCTION f_type_of() RETURNS TYPE OF t1.c1 BEGIN SELECT 1; RETURN 1; END',
            'CREATE FUNCTION f_row_type_of() RETURNS ROW TYPE OF t1 BEGIN SELECT 1; RETURN 1; END',
        ])('tracks MySQL/MariaDB compound header options: %s', (first) => {
            expect(splitQueries(`${first};\nSELECT 3;`, 'mysql')).toEqual([first, 'SELECT 3']);
        });

        it.each<[string, string]>([
            [
                'CREATE PROCEDURE begin(IN begin DATE) SELECT begin FROM shifts WHERE begin IS NOT NULL',
                'DROP TABLE scratch',
            ],
            [
                'CREATE TRIGGER begin AFTER INSERT ON begin FOR EACH ROW FOLLOWS other_t DELETE FROM spans WHERE begin IS NULL',
                'TRUNCATE TABLE scratch',
            ],
            [
                'CREATE EVENT begin ON SCHEDULE EVERY 1 DAY DO UPDATE spans SET finish = begin WHERE begin IS NOT NULL',
                'DELETE FROM scratch',
            ],
            [
                'CREATE DEFINER = procedure@localhost VIEW v AS SELECT begin FROM shifts',
                'SELECT 1',
            ],
            [
                'CREATE DEFINER = root@server PROCEDURE p() SELECT begin FROM shifts',
                'DELETE FROM scratch',
            ],
            [
                "CREATE DEFINER = 'root' PROCEDURE p() SELECT begin FROM shifts",
                'DELETE FROM scratch',
            ],
            [
                'CREATE FUNCTION f_type_of_single(begin INT) RETURNS TYPE OF t1.c1 RETURN begin',
                'DELETE FROM scratch',
            ],
        ])('tracks MySQL/MariaDB single-body header options and begin identifiers: %s', (first, second) => {
            expect(splitQueries(`${first};\n${second};`, 'mysql')).toEqual([first, second]);
        });

        it('reads long routine headers', () => {
            const procedure =
                'CREATE OR REPLACE DEFINER = root@localhost PROCEDURE p() BEGIN SELECT 1; SELECT 2; END';
            expect(splitQueries(`${procedure}; SELECT 3`, 'mysql')).toEqual([
                procedure,
                'SELECT 3',
            ]);
        });

        it.each([
            'CREATE PROCEDURE p AS BEGIN SELECT 1; SELECT 2; END',
            'CREATE PROCEDURE p IS BEGIN SELECT 1; SELECT 2; END',
            'CREATE PROCEDURE p() AS BEGIN SELECT 1; SELECT 2; END',
            'CREATE PROCEDURE p() IS BEGIN SELECT 1; SELECT 2; END',
            'CREATE PROCEDURE p() DETERMINISTIC AS BEGIN SELECT 1; SELECT 2; END',
            'CREATE FUNCTION f RETURN INT AS BEGIN SELECT 1; RETURN 1; END',
            'CREATE FUNCTION f() RETURN INT IS BEGIN SELECT 1; RETURN 1; END',
        ])('supports MariaDB Oracle-mode AS/IS and RETURN compound headers: %s', (first) => {
            expect(splitQueries(`${first};\nSELECT 3;`, 'mysql')).toEqual([first, 'SELECT 3']);
        });

        it('supports MariaDB Oracle-mode single-statement RETURN header with begin parameter', () => {
            expect(
                splitQueries(
                    'CREATE FUNCTION f(begin INT) RETURN INT RETURN begin;\nDELETE FROM scratch;',
                    'mysql',
                ),
            ).toEqual([
                'CREATE FUNCTION f(begin INT) RETURN INT RETURN begin',
                'DELETE FROM scratch',
            ]);
        });

        it.each([
            'CREATE PROCEDURE p AS BEGIN FOR i IN 1..3 LOOP SELECT i; END LOOP; END',
            'CREATE PROCEDURE p AS BEGIN WHILE i < 3 LOOP i := i + 1; END LOOP; END',
            'CREATE PROCEDURE p AS BEGIN WHILE a < 3 LOOP FOR i IN 1..3 LOOP SELECT i; END LOOP; END LOOP; END',
            'CREATE PROCEDURE p AS BEGIN FOR i IN 1..3 LOOP LOOP EXIT; END LOOP; END LOOP; END',
            'CREATE PROCEDURE p() FOR i IN 1..3 LOOP SELECT i; END LOOP',
            'CREATE PROCEDURE p(i INT) WHILE i < 3 LOOP SET i = i + 1; END LOOP',
            'CREATE PROCEDURE p AS BEGIN begin: FOR i IN 1..3 LOOP SELECT i; END LOOP begin; END',
            'CREATE PROCEDURE p AS BEGIN FOR i IN 1..3 LOOP SELECT i; END /* loop */ LOOP; END',
            'CREATE PROCEDURE p AS BEGIN WHILE CASE WHEN a THEN 1 ELSE 0 END LOOP SELECT 1; END LOOP; END',
        ])('closes MariaDB Oracle-mode FOR/WHILE loops ending with END LOOP: %s', (first) => {
            expect(splitQueries(`${first};\nDELETE FROM s;`, 'mysql')).toEqual([
                first,
                'DELETE FROM s',
            ]);
        });

        it.each([
            'CREATE FUNCTION f() RETURNS VARCHAR(20) COMPRESSED BEGIN RETURN NULL; END',
            'CREATE FUNCTION f() RETURNS VARCHAR(20) COMPRESSED=zlib BEGIN RETURN NULL; END',
            'CREATE FUNCTION f() RETURNS VARCHAR(20) COMPRESSED = zlib DETERMINISTIC BEGIN SELECT 1; RETURN NULL; END',
            "CREATE FUNCTION f() RETURNS VARCHAR(20) COMPRESSED = 'zlib' BEGIN RETURN NULL; END",
        ])('supports COMPRESSED and COMPRESSED=method function return types: %s', (first) => {
            expect(splitQueries(`${first};\nSELECT 3;`, 'mysql')).toEqual([first, 'SELECT 3']);
        });

        it('supports COMPRESSED=method single-statement function with begin parameter', () => {
            expect(
                splitQueries(
                    'CREATE FUNCTION f(begin INT) RETURNS VARCHAR(20) COMPRESSED=zlib RETURN begin;\nDELETE FROM scratch;',
                    'mysql',
                ),
            ).toEqual([
                'CREATE FUNCTION f(begin INT) RETURNS VARCHAR(20) COMPRESSED=zlib RETURN begin',
                'DELETE FROM scratch',
            ]);
        });

        it.each([
            'CREATE PROCEDURE p() blöck_label:\nBEGIN SELECT 1; SELECT 2; END blöck_label',
            'CREATE PROCEDURE p() straße: BEGIN SELECT 1; SELECT 2; END straße',
            'CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW FOLLOWS othér_t BEGIN DELETE FROM b; DELETE FROM c; END',
        ])('reads complete non-ASCII identifiers before selecting SINGLE_BODY: %s', (first) => {
            expect(splitQueries(`${first};\nSELECT 3;`, 'mysql')).toEqual([first, 'SELECT 3']);
        });

        it.each([
            'CREATE FUNCTION f() RETURNS /*!80000 INT */\nBEGIN RETURN 1; END',
            'CREATE PROCEDURE p /*!80000 () */ BEGIN SELECT 1; SELECT 2; END',
            "CREATE FUNCTION f() RETURNS VARCHAR(20) CHARSET /*!80000 utf8mb4 */ BEGIN RETURN 'a'; END",
            "CREATE FUNCTION f() RETURNS VARCHAR(20) /*!80000 CHARSET */ utf8mb4 BEGIN RETURN 'a'; END",
            'CREATE /*!50017 DEFINER=`root`@`localhost`*/ TRIGGER t AFTER INSERT ON a FOR EACH ROW BEGIN DELETE FROM b; DELETE FROM c; END',
        ])('preserves routine header progress through executable comments: %s', (first) => {
            expect(splitQueries(`${first};\nSELECT 2;`, 'mysql')).toEqual([first, 'SELECT 2']);
        });

        it('preserves single-statement routine header progress through executable comments', () => {
            expect(
                splitQueries(
                    'CREATE PROCEDURE p /*!80000 (IN begin INT) */ SELECT begin FROM t;\nDELETE FROM scratch;',
                    'mysql',
                ),
            ).toEqual([
                'CREATE PROCEDURE p /*!80000 (IN begin INT) */ SELECT begin FROM t',
                'DELETE FROM scratch',
            ]);
        });

        it.each([
            'CREATE FUNCTION f() RETURNS LONG VARCHARACTER BEGIN RETURN NULL; END',
            'CREATE FUNCTION f() RETURNS NATIONAL VARCHARACTER(20) BEGIN RETURN NULL; END',
        ])('accepts VARCHARACTER as a return-type continuation: %s', (first) => {
            expect(splitQueries(`${first};\nSELECT 9;`, 'mysql')).toEqual([first, 'SELECT 9']);
        });

        it('accepts VARCHARACTER in a single-statement function with begin parameter', () => {
            expect(
                splitQueries(
                    'CREATE FUNCTION f(begin INT) RETURNS NATIONAL VARCHARACTER(20) RETURN begin;\nDELETE FROM scratch;',
                    'mysql',
                ),
            ).toEqual([
                'CREATE FUNCTION f(begin INT) RETURNS NATIONAL VARCHARACTER(20) RETURN begin',
                'DELETE FROM scratch',
            ]);
        });

        it.each([
            'CREATE TRIGGER t AFTER INSERT ON a FOR EACH ROW\n' +
                'IF NEW.a THEN\n' +
                '  BEGIN DELETE FROM b; DELETE FROM c; END;\n' +
                'END IF',
            'CREATE PROCEDURE p(x INT) CASE x WHEN 1 THEN SELECT 1; ELSE SELECT 2; END CASE',
            'CREATE PROCEDURE p() lbl: LOOP LEAVE lbl; SELECT 1; END LOOP lbl',
            'CREATE PROCEDURE p(i INT) WHILE i > 0 DO SET i = i - 1; END WHILE',
            'CREATE PROCEDURE p(i INT) REPEAT SET i = i - 1; UNTIL i <= 0 END REPEAT',
            'CREATE PROCEDURE p() FOR i IN 1..5 DO SELECT i; SELECT i + 1; END FOR',
            'CREATE PROCEDURE p() BEGIN SELECT CASE WHEN x THEN 1 ELSE 2 END FOR UPDATE; SELECT 2; END',
            'CREATE PROCEDURE p() BEGIN DO IF(1, 2, 3); SELECT 2; END',
        ])('tracks compound control-statement bodies and nested blocks: %s', (first) => {
            expect(splitQueries(`${first};\nSELECT 9;`, 'mysql')).toEqual([first, 'SELECT 9']);
        });

        it.each([
            'CREATE PROCEDURE p()\nBEGIN\n  /*!99999 BEGIN */\n  SELECT 1;\nEND',
            'CREATE PROCEDURE p() BEGIN /*!99999 END */ SELECT 1; SELECT 2; END',
            'CREATE PROCEDURE p() /*!99999 BEGIN */ SELECT 1',
            'CREATE PROCEDURE p() BEGIN /*! BEGIN */ SELECT 1; END; SELECT 2; END',
            '/*!50003 CREATE DEFINER=`root`@`localhost` PROCEDURE `p`() BEGIN SELECT 1; SELECT 2; END */',
        ])('ignores version-gated executable comments for the body stack: %s', (first) => {
            expect(splitQueries(`${first};\nSELECT 9;`, 'mysql')).toEqual([first, 'SELECT 9']);
        });

        it('still splits transactions and routines without a BEGIN body', () => {
            expect(splitQueries('BEGIN; SELECT 1; COMMIT;', 'mysql')).toEqual([
                'BEGIN',
                'SELECT 1',
                'COMMIT',
            ]);
            expect(
                splitQueries(
                    'CREATE FUNCTION f() RETURNS INT DETERMINISTIC RETURN 1; SELECT f();',
                    'mysql',
                ),
            ).toEqual(['CREATE FUNCTION f() RETURNS INT DETERMINISTIC RETURN 1', 'SELECT f()']);
            expect(
                splitQueries('CREATE TABLE t (`begin` INT, event INT); SELECT 1;', 'mysql'),
            ).toHaveLength(2);
        });

        it('keeps splitting on a DELIMITER set by the script', () => {
            const sql =
                'DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END//\nDELIMITER ;\nSELECT 3;';
            expect(splitQueries(sql, 'mysql')).toEqual([
                'CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END',
                'SELECT 3',
            ]);
        });
    });
});
