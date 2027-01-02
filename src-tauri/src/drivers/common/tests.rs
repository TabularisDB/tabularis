use crate::drivers::driver_trait::{DriverCapabilities, SqlDialect};

use super::{
    build_count_query, build_paginated_query, build_paginated_query_for, calculate_query_timing,
    calculate_query_timing_from_start, check_explainable_statement,
    check_explainable_statement_for_dialect, decode_blob_wire_format, encode_blob,
    encode_blob_full, ends_in_unclosed_block_comment, full_type_if_distinct, has_unread_row_limit,
    i64_to_json, is_explainable_query, is_explainable_query_for, is_select_query,
    is_select_query_for, parse_unsafe_bigint_string, returns_result_set, returns_result_set_for,
    strip_leading_sql_comments, strip_leading_sql_comments_for, strip_limit_offset,
    transaction_effect, u64_to_json, ScanRules, TransactionEffect, DEFAULT_MAX_BLOB_SIZE,
    JS_MAX_SAFE_INTEGER, JS_MAX_SAFE_UINT, MAX_BLOB_PREVIEW_SIZE,
};

const MYSQL: ScanRules = ScanRules {
    hash_comments: true,
    line_comment_requires_space: true,
    backslash_escapes: true,
    dollar_quoting: false,
    negative_limit_unbounded: false,
    sqlite_syntax: false,
};

const POSTGRES_SQLITE: ScanRules = ScanRules {
    hash_comments: false,
    line_comment_requires_space: false,
    backslash_escapes: false,
    dollar_quoting: false,
    negative_limit_unbounded: false,
    sqlite_syntax: false,
};

const POSTGRES: ScanRules = ScanRules {
    dollar_quoting: true,
    ..POSTGRES_SQLITE
};

/// SQLite's rules: as [`POSTGRES_SQLITE`], a negative LIMIT is no limit, and
/// `[...]` names and `?` parameters are read.
const SQLITE: ScanRules = ScanRules {
    negative_limit_unbounded: true,
    sqlite_syntax: true,
    ..POSTGRES_SQLITE
};

#[test]
fn test_decode_blob_wire_format_valid() {
    // Encode some known bytes, then verify decode round-trips correctly
    let original = b"hello blob";
    let encoded = encode_blob(original);
    let decoded = decode_blob_wire_format(&encoded, DEFAULT_MAX_BLOB_SIZE)
        .expect("should decode valid wire format");
    assert_eq!(decoded, original);
}

#[test]
fn test_decode_blob_wire_format_not_wire_format() {
    assert!(decode_blob_wire_format("plain string", DEFAULT_MAX_BLOB_SIZE).is_none());
    assert!(decode_blob_wire_format("BLOB_NOT_VALID", DEFAULT_MAX_BLOB_SIZE).is_none());
    assert!(decode_blob_wire_format("", DEFAULT_MAX_BLOB_SIZE).is_none());
    assert!(decode_blob_wire_format("__USE_DEFAULT__", DEFAULT_MAX_BLOB_SIZE).is_none());
}

#[test]
fn test_decode_blob_wire_format_truncated_preview() {
    // Even if the wire format contains only a truncated preview, the decoded
    // bytes should equal the preview portion (first MAX_BLOB_PREVIEW_SIZE bytes)
    let data: Vec<u8> = (0u8..=255u8)
        .cycle()
        .take(MAX_BLOB_PREVIEW_SIZE * 2)
        .collect();
    let wire = encode_blob(&data);
    let decoded = decode_blob_wire_format(&wire, DEFAULT_MAX_BLOB_SIZE)
        .expect("should decode truncated wire format");
    assert_eq!(decoded, &data[..MAX_BLOB_PREVIEW_SIZE]);
}

#[test]
fn test_decode_blob_wire_format_composite_mime() {
    // MIME types with plus signs (e.g. image/svg+xml) must be handled correctly
    let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>";
    let wire = encode_blob(svg);
    let decoded = decode_blob_wire_format(&wire, DEFAULT_MAX_BLOB_SIZE)
        .expect("should decode svg wire format");
    assert_eq!(decoded, svg);
}

#[test]
fn test_strip_leading_sql_comments_line() {
    assert_eq!(
        strip_leading_sql_comments("-- comment\nSELECT 1"),
        "SELECT 1"
    );
    assert_eq!(
        strip_leading_sql_comments("-- line1\n-- line2\nSELECT 1"),
        "SELECT 1"
    );
}

#[test]
fn test_strip_leading_sql_comments_block() {
    assert_eq!(
        strip_leading_sql_comments("/* block */ SELECT 1"),
        "SELECT 1"
    );
    assert_eq!(
        strip_leading_sql_comments("/* a */ /* b */ SELECT 1"),
        "SELECT 1"
    );
}

#[test]
fn test_strip_leading_sql_comments_mixed() {
    assert_eq!(
        strip_leading_sql_comments("-- line\n/* block */\nSELECT 1"),
        "SELECT 1"
    );
}

#[test]
fn test_strip_leading_sql_comments_no_comments() {
    assert_eq!(strip_leading_sql_comments("SELECT 1"), "SELECT 1");
    assert_eq!(strip_leading_sql_comments("  SELECT 1"), "SELECT 1");
}

#[test]
fn test_strip_leading_sql_comments_keeps_hash_without_hash_comments() {
    assert_eq!(
        strip_leading_sql_comments("# note\nSELECT 1"),
        "# note\nSELECT 1"
    );
    assert!(!returns_result_set("# note\nSELECT 1"));
}

#[test]
fn test_strip_leading_sql_comments_for_hash_comments() {
    assert_eq!(
        strip_leading_sql_comments_for("# note\n-- x\n#y\n/* z */ SELECT 1", true),
        "SELECT 1"
    );
    assert_eq!(strip_leading_sql_comments_for("# only comment", true), "");
    // Without hash comments the `#` line stays, exactly as before.
    assert_eq!(
        strip_leading_sql_comments_for("# note\nSELECT 1", false),
        strip_leading_sql_comments("# note\nSELECT 1")
    );
}

#[test]
fn test_returns_result_set_for_statements_that_return_rows() {
    // These return rows, which the execute path used to drop.
    for query in [
        "CHECK TABLE orders",
        "ANALYZE TABLE orders",
        "ANALYZE SELECT * FROM orders",
        "OPTIMIZE TABLE orders",
        "REPAIR TABLE orders",
        "CHECKSUM TABLE orders",
        "HELP 'contents'",
    ] {
        assert!(returns_result_set(query), "{query}");
    }
    // A cursor FETCH would be cut at the editor's row limit after the cursor
    // moved past every row, so it is left out on purpose.
    for query in [
        "FETCH 10 FROM orders_cursor",
        "MOVE 10 IN orders_cursor",
        "CLOSE orders_cursor",
    ] {
        assert!(!returns_result_set(query), "{query}");
    }
}

#[test]
fn test_returns_result_set_for_hash_comments() {
    assert!(returns_result_set_for("# note\nSELECT 1", true));
    assert!(returns_result_set_for("#a\n# b\nSHOW TABLES", true));
    assert!(!returns_result_set_for(
        "# note\nINSERT INTO t VALUES (1)",
        true
    ));
    assert!(!returns_result_set_for("# note\nSELECT 1", false));
    // MySQL's resolved syntax has hash comments; PostgreSQL's does not.
    use crate::drivers::driver_trait::SqlDialect;
    use crate::drivers::sql_syntax::SqlSyntax;
    assert!(SqlSyntax::preset(Some(SqlDialect::Mysql)).hash_comments);
    assert!(!SqlSyntax::preset(Some(SqlDialect::Postgres)).hash_comments);
}

#[test]
fn test_returns_result_set_for_dml_with_returning() {
    for q in [
        "INSERT INTO t (a) VALUES (1) RETURNING id",
        "insert into t values (1) returning *",
        "UPDATE t SET a = 1 WHERE id = 2 RETURNING a, id",
        "DELETE FROM t WHERE id = 1 RETURNING *;",
        "-- header\nDELETE FROM t RETURNING id",
        "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE RETURNING t.id",
        "REPLACE INTO t VALUES (1) RETURNING id",
        "INSERT INTO t SELECT * FROM s RETURNING\n  id",
        // The keyword may touch punctuation.
        "DELETE FROM t RETURNING*",
        "UPDATE t SET a = 1 RETURNING*;",
    ] {
        assert!(returns_result_set(q), "{q}");
    }
    for q in [
        "INSERT INTO t (a) VALUES (1)",
        "INSERT INTO t (note) VALUES ('RETURNING soon')",
        "INSERT INTO t (\"returning\") VALUES (1)",
        "INSERT INTO t SELECT * FROM (SELECT 1 AS returning) s",
        "UPDATE t SET a = 1",
        "CREATE FUNCTION f() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql",
        // A RETURNING in a comment is not a clause.
        "UPDATE orders SET status = 'closed' WHERE id = 1 -- RETURNING is not needed here",
        "UPDATE orders SET status = 'closed' --RETURNING id",
        "DELETE FROM t /* RETURNING id */ WHERE id = 1",
        // A longer name that starts with the keyword is not the clause.
        "UPDATE t SET returning_count = 1",
        "UPDATE t SET returning$flag = 1",
        "UPDATE t SET returningé = 1",
    ] {
        assert!(!returns_result_set(q), "{q}");
    }
    // MySQL/MariaDB: `#` starts a comment, and `--` needs a space after it.
    assert!(!returns_result_set_for(
        "DELETE FROM t WHERE id = 1 # RETURNING id",
        true
    ));
    assert!(!returns_result_set_for(
        "DELETE FROM t WHERE id = 1 -- RETURNING id",
        true
    ));
    assert!(returns_result_set_for(
        "DELETE FROM t WHERE id = 1 RETURNING id",
        true
    ));
}

#[test]
fn test_mysql_dml_with_returning_identifier_does_not_fetch_rows() {
    for query in [
        "UPDATE metrics SET returning = 7 WHERE id = 1",
        "UPDATE metrics SET returning=7 WHERE id = 1",
        "UPDATE metrics SET returning /* column */ = 7 WHERE id = 1",
        "UPDATE m2 SET x = returning + 1 WHERE id = 1",
        "UPDATE m2 SET x = returning WHERE id = 1",
        "UPDATE m2 SET x= /* RHS */ returning WHERE id = 1",
        "UPDATE m2 SET x = 9 WHERE returning > 0",
        "DELETE FROM m2 WHERE returning IS NULL",
        "DELETE FROM m2 WHERE id = 1 AND returning",
        "DELETE FROM m2 WHERE id+ returning > 0",
        "DELETE FROM m2 WHERE id = returning;",
        "DELETE FROM returning WHERE id = 1",
        "INSERT INTO m2 VALUES (1, 0) ON DUPLICATE KEY UPDATE x = returning",
        "INSERT INTO m2 SELECT id, returning FROM source",
        "INSERT INTO m2 SELECT id returning FROM source",
        "DELETE FROM m2 WHERE source.returning > 0",
        "DELETE FROM m2 WHERE `source`.returning > 0",
    ] {
        assert!(!returns_result_set_for(query, true), "{query}");
    }
}

#[test]
fn test_mariadb_dml_returning_still_fetches_rows() {
    for query in [
        "INSERT INTO t (a) VALUES (1) RETURNING id",
        "INSERT INTO t SET a = 1 RETURNING (id + 1)",
        "REPLACE INTO t VALUES (1) returning*",
        "DELETE FROM t WHERE id = 1 RETURNING -id",
    ] {
        assert!(returns_result_set_for(query, true), "{query}");
    }
}

#[test]
fn test_returns_result_set_for_sqlite_brackets_and_positional_parameters() {
    assert!(!returns_result_set("UPDATE t SET [before RETURNING after] = 1"));
    assert!(!returns_result_set("UPDATE t SET x = ([before ) RETURNING after])"));
    assert!(returns_result_set("UPDATE t SET x=?RETURNING x"));
    assert!(returns_result_set("UPDATE t SET x=?1RETURNING x"));
}

#[test]
fn test_returns_result_set_for_parenthesized_queries() {
    // MySQL needs the parentheses when each UNION branch has its own
    // ORDER BY / LIMIT. Executed for a row count, these lost their rows.
    for query in [
        "(SELECT id FROM t ORDER BY id LIMIT 2) UNION ALL (SELECT id FROM t ORDER BY id DESC LIMIT 1)",
        "(SELECT id FROM t WHERE id < 2) UNION (SELECT id FROM t WHERE id > 8) ORDER BY id",
        "(SELECT 1)",
        "(select 1);",
        "((SELECT 1))",
        "( SELECT 1 )",
        "-- header\n(SELECT 1)",
        "# header\n(SELECT 1)",
        "/* header */ (SELECT 1)",
        "(\n-- header\nSELECT 1)",
        "( /* a */ ( # b\n SELECT 1))",
        "(TABLE t) ORDER BY id LIMIT 2",
        "(VALUES ROW(1, 'a'), ROW(2, 'b'))",
        "(WITH x AS (SELECT id FROM t) SELECT id FROM x)",
        "(SELECT id FROM t WHERE id = 3 FOR UPDATE)",
    ] {
        assert!(returns_result_set_for(query, true), "{query}");
    }
}

#[test]
fn test_returns_result_set_for_parenthesized_queries_that_name_into() {
    // `into` as a name, in a string or in a comment is not the clause.
    for query in [
        "(SELECT o.into FROM odd o)",
        "(SELECT `o`.into FROM odd o)",
        "(SELECT id FROM lab.into)",
        "(SELECT @into)",
        "(SELECT `into` FROM odd)",
        "(SELECT into_count FROM odd)",
        "(SELECT 'INTO @t' AS note)",
        "(SELECT id FROM odd /* INTO @t */)",
        "(SELECT id FROM odd) -- INTO @t",
        "(SELECT id FROM odd) # INTO @t",
    ] {
        assert!(returns_result_set_for(query, true), "{query}");
    }
}

#[test]
fn test_parenthesized_query_with_into_keeps_its_row_count() {
    // With INTO the rows go to variables or a file and MySQL answers with a
    // row count, which only the execute path reports.
    for query in [
        "(SELECT total FROM orders WHERE id = 1) INTO @t",
        "(SELECT total FROM orders WHERE id = 1 INTO @t)",
        "(SELECT total INTO @t FROM orders WHERE id = 1)",
        "(SELECT 1 AS n UNION SELECT 3 UNION SELECT 2) ORDER BY n LIMIT 1 OFFSET 1 INTO @t",
        "(SELECT total FROM orders WHERE id = 1) UNION ALL (SELECT total FROM orders WHERE id = 9) INTO @t",
        "(SELECT total FROM orders WHERE id = 9) UNION ALL (SELECT total INTO @t FROM orders WHERE id = 1)",
        "((SELECT total FROM orders WHERE id = 1)) INTO @t",
        "((SELECT total FROM orders WHERE id = 1 INTO @t))",
        "(SELECT id, total FROM orders WHERE id = 1) INTO @a, @b",
        "(SELECT total FROM orders WHERE id = 1)\n  into\t@t",
        "(SELECT total FROM orders WHERE id = 1)INTO @t",
        "(SELECT total FROM orders WHERE id = 1) INTO@t",
        "(SELECT total FROM orders WHERE id = 1) INTO /* v */ @t",
        "(TABLE totals) INTO @t",
        "(VALUES ROW(4)) INTO @t",
        "(SELECT id FROM orders) INTO OUTFILE '/tmp/orders.csv'",
        "(SELECT id FROM orders) INTO DUMPFILE '/tmp/orders.bin'",
    ] {
        assert!(!returns_result_set_for(query, true), "{query}");
    }
}

#[test]
fn test_returns_result_set_for_parentheses_that_do_not_open_a_query() {
    // A parenthesis later in the statement changes nothing.
    assert!(returns_result_set_for(
        "SELECT id FROM t UNION ALL (SELECT id FROM t ORDER BY id LIMIT 1)",
        true
    ));
    for query in [
        "INSERT INTO t (id) VALUES (1)",
        "INSERT INTO t (SELECT id FROM s)",
        // Not statements MySQL accepts; they keep the execute path and its error.
        "(UPDATE t SET a = 1)",
        "(DELETE FROM t)",
        "(INSERT INTO t VALUES (1))",
        "()",
        "(",
        "((",
        "(-- only a comment",
        "( /* never closed",
    ] {
        assert!(!returns_result_set_for(query, true), "{query}");
    }
    // SQLite has no parenthesized query statement, so its routing stays as it is.
    assert!(!returns_result_set("(SELECT 1)"));
    assert!(!returns_result_set("(VALUES (1))"));
}

#[test]
fn test_strip_leading_parentheses_for() {
    use super::query::strip_leading_parentheses_for;

    assert_eq!(
        strip_leading_parentheses_for("(SELECT 1)", false),
        "SELECT 1)"
    );
    assert_eq!(
        strip_leading_parentheses_for("  ( ( SELECT 1 ) )", false),
        "SELECT 1 ) )"
    );
    // Comments and parentheses in any order.
    assert_eq!(
        strip_leading_parentheses_for("-- a\n( /* b */ (\n-- c\nSELECT 1))", false),
        "SELECT 1))"
    );
    assert_eq!(
        strip_leading_parentheses_for("( # note\n SELECT 1)", true),
        "SELECT 1)"
    );
    // Without hash comments a `#` is code, and the peel stops at it.
    assert_eq!(
        strip_leading_parentheses_for("( # note\n SELECT 1)", false),
        "# note\n SELECT 1)"
    );
    // Only the parentheses a statement starts with are peeled.
    assert_eq!(
        strip_leading_parentheses_for("SELECT (1)", false),
        "SELECT (1)"
    );
    assert_eq!(strip_leading_parentheses_for("()", false), ")");
    // Nothing but parentheses, or a comment that never ends, leaves nothing.
    assert_eq!(strip_leading_parentheses_for("", false), "");
    assert_eq!(strip_leading_parentheses_for("((", false), "");
    assert_eq!(
        strip_leading_parentheses_for("(-- only a comment", false),
        ""
    );
    assert_eq!(
        strip_leading_parentheses_for("( /* never closed", false),
        ""
    );
}

#[test]
fn test_has_into_clause() {
    use super::query::has_into_clause;

    // At any depth, and whatever the keyword touches.
    for statement in [
        "(SELECT 1) INTO @t",
        "(SELECT 1 INTO @t)",
        "((SELECT 1 INTO @t))",
        "(SELECT 1) UNION ALL (SELECT 2 INTO @t FROM dual)",
        "(SELECT 1)into@t",
    ] {
        assert!(has_into_clause(statement, MYSQL), "{statement}");
    }
    // A name, a string and a comment are not the clause.
    for statement in [
        "(SELECT 1)",
        "(SELECT o.into, @into, `into`, into_count FROM odd o)",
        "(SELECT 'INTO @t') -- INTO @t",
        "(SELECT 1 /* INTO @t */)",
        "(SELECT ') INTO @t (' FROM odd)",
        "((SELECT 1",
    ] {
        assert!(!has_into_clause(statement, MYSQL), "{statement}");
    }
}

#[test]
fn test_strip_leading_sql_comments_unterminated() {
    assert_eq!(strip_leading_sql_comments("-- only comment"), "");
    assert_eq!(strip_leading_sql_comments("/* never closed"), "");
}

#[test]
fn test_is_explainable_query_dml() {
    assert!(is_explainable_query("SELECT * FROM users"));
    assert!(is_explainable_query("  select * from users"));
    assert!(is_explainable_query("INSERT INTO users VALUES (1)"));
    assert!(is_explainable_query("UPDATE users SET name = 'test'"));
    assert!(is_explainable_query("DELETE FROM users WHERE id = 1"));
    assert!(is_explainable_query("REPLACE INTO users VALUES (1, 'a')"));
    assert!(is_explainable_query(
        "WITH cte AS (SELECT 1) SELECT * FROM cte"
    ));
    assert!(is_explainable_query("TABLE users"));
    assert!(is_explainable_query(
        "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET v = s.v"
    ));
}

#[test]
fn test_is_explainable_query_ddl() {
    assert!(!is_explainable_query("CREATE INDEX idx ON t(col)"));
    assert!(!is_explainable_query("CREATE TABLE users (id INT)"));
    assert!(!is_explainable_query("DROP TABLE users"));
    assert!(!is_explainable_query(
        "ALTER TABLE users ADD COLUMN name TEXT"
    ));
    assert!(!is_explainable_query("TRUNCATE TABLE users"));
    assert!(!is_explainable_query("GRANT SELECT ON users TO 'user'"));
    assert!(!is_explainable_query("REVOKE SELECT ON users FROM 'user'"));
}

#[test]
fn test_is_explainable_query_whitespace() {
    assert!(is_explainable_query("\n\t  SELECT 1"));
    assert!(!is_explainable_query("\n\t  CREATE INDEX idx ON t(col)"));
}

#[test]
fn test_is_explainable_query_with_comments() {
    assert!(is_explainable_query(
        "-- BEFORE index: full scan\nSELECT * FROM audit_log"
    ));
    assert!(is_explainable_query(
        "/* explain this */ SELECT * FROM users"
    ));
    assert!(is_explainable_query(
        "-- comment\n-- another\nDELETE FROM users WHERE id = 1"
    ));
    assert!(!is_explainable_query(
        "-- setup\nCREATE INDEX idx ON t(col)"
    ));
}

#[test]
fn test_is_select_query() {
    assert!(is_select_query("SELECT * FROM users"));
    assert!(is_select_query("  select * from users"));
    assert!(is_select_query("\n\tSELECT id FROM posts"));
    assert!(!is_select_query("UPDATE users SET name = 'test'"));
    assert!(!is_select_query("DELETE FROM users"));
    assert!(!is_select_query("INSERT INTO users VALUES (1)"));
}

#[test]
fn test_is_select_query_with_leading_comments() {
    assert!(is_select_query("-- header\nSELECT * FROM users"));
    assert!(is_select_query("-- l1\n-- l2\n\nSELECT id FROM posts"));
    assert!(is_select_query("/* block comment */SELECT * FROM users"));
    assert!(is_select_query(
        "-- ============\n-- title\n-- ============\n\nSELECT 1"
    ));
    assert!(!is_select_query("-- header\nUPDATE users SET name = 't'"));
    assert!(!is_select_query("/* sel */ INSERT INTO t VALUES (1)"));
}

#[test]
fn test_is_select_query_for_hash_comments() {
    assert!(is_select_query_for("# note\nSELECT * FROM users", true));
    assert!(is_select_query_for("# a\n-- b\n/* c */ SELECT 1", true));
    assert!(!is_select_query_for("# note\nUPDATE users SET a = 1", true));
    // Without hash comments a leading `#` is code, not a comment.
    assert!(!is_select_query_for("# note\nSELECT 1", false));
    assert!(!is_select_query("# note\nSELECT 1"));
}

#[test]
fn test_is_explainable_query_for_hash_comments() {
    assert!(is_explainable_query_for("# note\nSELECT 1", true));
    assert!(is_explainable_query_for("# note\nDELETE FROM t", true));
    assert!(!is_explainable_query_for("# note\nDROP TABLE t", true));
    assert!(!is_explainable_query_for("# note\nSELECT 1", false));
    assert!(!is_explainable_query("# note\nSELECT 1"));
}

#[test]
fn test_calculate_offset() {
    assert_eq!(super::calculate_offset(1, 100), 0);
    assert_eq!(super::calculate_offset(2, 100), 100);
    assert_eq!(super::calculate_offset(3, 50), 100);
    assert_eq!(super::calculate_offset(10, 25), 225);
}

#[test]
fn test_strip_limit_offset_with_limit() {
    assert_eq!(
        strip_limit_offset("SELECT * FROM t ORDER BY id LIMIT 50"),
        "SELECT * FROM t ORDER BY id"
    );
}

#[test]
fn test_strip_limit_offset_with_limit_and_offset() {
    assert_eq!(
        strip_limit_offset("SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 10"),
        "SELECT * FROM t ORDER BY id"
    );
}

#[test]
fn test_strip_limit_offset_no_limit() {
    assert_eq!(
        strip_limit_offset("SELECT * FROM t ORDER BY id"),
        "SELECT * FROM t ORDER BY id"
    );
}

#[test]
fn test_strip_limit_offset_only_offset() {
    assert_eq!(
        strip_limit_offset("SELECT * FROM t OFFSET 5"),
        "SELECT * FROM t"
    );
}

#[test]
fn test_strip_limit_offset_table_name_contains_limit() {
    assert_eq!(
        strip_limit_offset("SELECT * FROM tapp_appointment_message_event_limit ORDER BY id"),
        "SELECT * FROM tapp_appointment_message_event_limit ORDER BY id"
    );
}

#[test]
fn test_strip_limit_offset_table_name_contains_limit_with_real_limit() {
    assert_eq!(
        strip_limit_offset(
            "SELECT * FROM tapp_appointment_message_event_limit ORDER BY id LIMIT 10"
        ),
        "SELECT * FROM tapp_appointment_message_event_limit ORDER BY id"
    );
}

#[test]
fn test_strip_limit_offset_quoted_identifier() {
    assert_eq!(
        strip_limit_offset(r#"SELECT * FROM "order_limit_table" WHERE x > 1 LIMIT 5 OFFSET 10"#),
        r#"SELECT * FROM "order_limit_table" WHERE x > 1"#
    );
}

#[test]
fn test_strip_limit_offset_string_literal_with_limit() {
    assert_eq!(
        strip_limit_offset("SELECT * FROM t WHERE name LIKE '%limit%' LIMIT 10"),
        "SELECT * FROM t WHERE name LIKE '%limit%'"
    );
}

#[test]
fn test_extract_user_limit_present() {
    assert_eq!(
        super::extract_user_limit("SELECT * FROM t LIMIT 50"),
        Some(50)
    );
}

#[test]
fn test_extract_user_limit_with_offset() {
    assert_eq!(
        super::extract_user_limit("SELECT * FROM t LIMIT 100 OFFSET 20"),
        Some(100)
    );
}

#[test]
fn test_extract_user_limit_absent() {
    assert_eq!(
        super::extract_user_limit("SELECT * FROM t ORDER BY id"),
        None
    );
}

#[test]
fn test_extract_user_limit_table_name_contains_limit() {
    assert_eq!(
        super::extract_user_limit("SELECT * FROM tapp_appointment_message_event_limit"),
        None
    );
}

#[test]
fn test_extract_user_limit_table_name_contains_limit_with_real_limit() {
    assert_eq!(
        super::extract_user_limit("SELECT * FROM tapp_appointment_message_event_limit LIMIT 10"),
        Some(10)
    );
}

#[test]
fn test_build_paginated_query_reads_sqlite_negative_limit_as_no_limit() {
    // SQLite has no OFFSET without LIMIT; `LIMIT -1` means no upper bound.
    // It used to be left in place, and a second LIMIT was appended.
    for q in [
        "SELECT * FROM t LIMIT -1 OFFSET 5",
        "SELECT * FROM t LIMIT 5, -1",
        "SELECT * FROM t ORDER BY id LIMIT -1 OFFSET 5;",
    ] {
        let base = if q.contains("ORDER BY") {
            "SELECT * FROM t ORDER BY id"
        } else {
            "SELECT * FROM t"
        };
        assert_eq!(
            build_paginated_query_for(q, 100, 2, SQLITE),
            format!("{base} LIMIT 101 OFFSET 105"),
            "{q}"
        );
    }
    assert_eq!(
        build_paginated_query_for("SELECT * FROM t LIMIT -1", 100, 1, SQLITE),
        "SELECT * FROM t LIMIT 101 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_keeps_an_offset_above_u32_max() {
    // The offset used to be cut to `u32` and fall back to 0, so the editor
    // showed rows the original query skips. Both SQLite spellings.
    for q in [
        "SELECT id FROM (SELECT 1 AS id) t LIMIT -1 OFFSET 4294967296",
        "SELECT id FROM (SELECT 1 AS id) t LIMIT 4294967296, -1",
    ] {
        assert_eq!(
            build_paginated_query_for(q, 100, 1, SQLITE),
            "SELECT id FROM (SELECT 1 AS id) t LIMIT 101 OFFSET 4294967296",
            "{q}"
        );
        assert_eq!(
            build_paginated_query_for(q, 100, 2, SQLITE),
            "SELECT id FROM (SELECT 1 AS id) t LIMIT 101 OFFSET 4294967396",
            "{q}"
        );
    }
    // The same for the other drivers.
    assert_eq!(
        build_paginated_query("SELECT * FROM t LIMIT 10 OFFSET 4294967296", 100, 1),
        "SELECT * FROM t LIMIT 10 OFFSET 4294967296"
    );
}

#[test]
fn test_build_paginated_query_returns_empty_sqlite_page_past_i64_max() {
    for q in [
        "SELECT id FROM t LIMIT -1 OFFSET 9223372036854775807",
        "SELECT id FROM t LIMIT 9223372036854775807, -1",
    ] {
        assert_eq!(
            build_paginated_query_for(q, 100, 1, SQLITE),
            "SELECT id FROM t LIMIT 101 OFFSET 9223372036854775807",
            "{q}"
        );
        assert_eq!(
            build_paginated_query_for(q, 100, 2, SQLITE),
            "SELECT id FROM t LIMIT 0 OFFSET 9223372036854775807",
            "{q}"
        );
    }
}

#[test]
fn test_build_paginated_query_leaves_negative_limit_to_mysql_and_postgres() {
    // MySQL and PostgreSQL reject a negative LIMIT; the query must still reach
    // them with it, so the user sees that error instead of a paged result.
    let q = "SELECT * FROM orders LIMIT -1";
    for result in [
        build_paginated_query(q, 100, 1),
        build_paginated_query_for(q, 100, 1, MYSQL),
        build_paginated_query_for(q, 100, 1, POSTGRES_SQLITE),
    ] {
        assert!(
            result.starts_with("SELECT * FROM orders LIMIT -1 "),
            "{result}"
        );
    }
    assert_eq!(
        super::extract_user_limit("SELECT * FROM t LIMIT -1 OFFSET 5"),
        None
    );
    assert_eq!(
        strip_limit_offset("SELECT * FROM t LIMIT 5, -1"),
        "SELECT * FROM t LIMIT 5, -1"
    );
}

#[test]
fn test_has_unread_row_limit_for_an_expression_count_or_offset() {
    // SQLite takes any scalar expression there; the scanner reads numbers.
    for q in [
        "SELECT * FROM t LIMIT 2+3",
        "SELECT * FROM t LIMIT 3 OFFSET 1+1",
        "SELECT * FROM t LIMIT 5 OFFSET (2 - 1) * 5",
        "SELECT * FROM t LIMIT (SELECT count(*) / 4 FROM t)",
        "SELECT * FROM t LIMIT 1+1, 2+3",
        // The offset is read, the count before it is not.
        "SELECT * FROM t ORDER BY id LIMIT 2*3 OFFSET 4;",
        "SELECT * FROM t LIMIT-1 OFFSET 5",
        "SELECT * FROM t LIMIT 2+3 -- five",
        "select * from t limit 2+3;\n-- done",
    ] {
        assert!(has_unread_row_limit(q, SQLITE), "{q}");
    }
}

#[test]
fn test_has_unread_row_limit_is_false_for_a_clause_the_scanner_reads() {
    for q in [
        "SELECT * FROM t",
        "SELECT * FROM t LIMIT 5",
        "SELECT * FROM t LIMIT 5 OFFSET 10;",
        "SELECT * FROM t LIMIT 10, 5 -- page 3",
        "SELECT * FROM t LIMIT -1 OFFSET 5",
        // LIMIT in a string, a quoted name, a comment or a subquery is not
        // the query's own clause.
        "SELECT 'LIMIT 2+3' AS \"limit\" FROM t",
        "SELECT * FROM t -- LIMIT 2+3\nORDER BY id",
        "SELECT * FROM (SELECT * FROM t LIMIT 2+3) s",
        // Names that start with the keyword.
        "SELECT limits, limit_rows FROM t ORDER BY limit_rows",
    ] {
        assert!(!has_unread_row_limit(q, SQLITE), "{q}");
    }
}

#[test]
fn test_has_unread_row_limit_for_a_keyword_glued_to_a_dot_or_a_bind_parameter() {
    // SQLite ends the keyword at the first character that cannot be part of
    // a name, so a leading-dot number or a bind parameter can follow it with
    // no space.
    for q in [
        "SELECT * FROM t LIMIT.5*2",
        "select * from t limit.5*2",
        "SELECT * FROM t LIMIT.5*30 OFFSET 2",
        "SELECT * FROM t LIMIT?1",
        "SELECT * FROM t LIMIT:n",
        "SELECT * FROM t LIMIT@n",
    ] {
        assert!(has_unread_row_limit(q, SQLITE), "{q}");
    }
}

#[test]
fn test_has_unread_row_limit_is_false_for_a_name_that_starts_with_the_keyword() {
    // `$` and digits continue a name in SQLite, so these are not the keyword.
    for q in [
        "SELECT limit$n, limit15 FROM t",
        "SELECT * FROM t ORDER BY n LIMIT$n",
    ] {
        assert!(!has_unread_row_limit(q, SQLITE), "{q}");
    }
}

#[test]
fn test_has_unread_row_limit_reads_the_limit_after_a_union() {
    let union = "SELECT a FROM t UNION SELECT b FROM u ORDER BY 1";
    assert!(has_unread_row_limit(&format!("{union} LIMIT 3+12"), SQLITE));
    assert!(!has_unread_row_limit(&format!("{union} LIMIT 15"), SQLITE));
}

#[test]
fn test_has_unread_row_limit_is_false_for_the_word_in_a_bracket_quoted_name() {
    // `[...]` quotes a name in SQLite, as "..." does, so the word inside it
    // is not the keyword and the page clause is pushed down.
    for q in [
        "SELECT n AS [my limit x] FROM t ORDER BY n",
        "SELECT n AS [top limit 3] FROM t ORDER BY n",
        "SELECT n AS [my limit.x] FROM t ORDER BY n",
    ] {
        assert!(!has_unread_row_limit(q, SQLITE), "{q}");
    }
}

#[test]
fn test_build_paginated_query_reads_a_limit_after_a_bracket_quoted_name() {
    // A quote, a comment marker or a parenthesis inside the brackets is part
    // of the name; the LIMIT after it is the query's own and is replaced.
    for name in ["it's", "5\" pipe", "a`b", "a(b", "a--b", "a/*b"] {
        let q = format!("SELECT n AS [{name}] FROM t ORDER BY n LIMIT 15");
        assert_eq!(
            build_paginated_query_for(&q, 10, 1, SQLITE),
            format!("SELECT n AS [{name}] FROM t ORDER BY n LIMIT 11 OFFSET 0"),
            "{q}"
        );
        assert!(!has_unread_row_limit(&q, SQLITE), "{q}");
    }
    // The same inside a subquery, and with the keyword against the bracket.
    assert_eq!(
        build_paginated_query_for(
            "SELECT * FROM (SELECT n AS [it's] FROM t) ORDER BY 1 LIMIT 15",
            10,
            2,
            SQLITE
        ),
        "SELECT * FROM (SELECT n AS [it's] FROM t) ORDER BY 1 LIMIT 5 OFFSET 10"
    );
    assert_eq!(
        build_paginated_query_for("SELECT n FROM [t]LIMIT 15", 10, 2, SQLITE),
        "SELECT n FROM [t] LIMIT 5 OFFSET 10"
    );
}

#[test]
fn test_build_paginated_query_keeps_the_page_clause_out_of_a_comment_after_a_bracket_quoted_name() {
    // The apostrophe in the name must not hide the trailing comment: the
    // page clause goes on its own line, not inside the comment.
    assert_eq!(
        build_paginated_query_for(
            "SELECT n AS [it's] FROM t ORDER BY n -- first rows",
            10,
            2,
            SQLITE
        ),
        "SELECT n AS [it's] FROM t ORDER BY n -- first rows\nLIMIT 11 OFFSET 10"
    );
}

#[test]
fn test_build_paginated_query_reads_a_limit_written_after_a_sqlite_parameter() {
    // `?` and `?NNN` are parameters in SQLite. The word before one ends
    // there, and a keyword can follow it with no space.
    assert_eq!(
        build_paginated_query_for("SELECT * FROM t WHERE a=?LIMIT 5", 10, 1, SQLITE),
        "SELECT * FROM t WHERE a=? LIMIT 5 OFFSET 0"
    );
    assert_eq!(
        build_paginated_query_for("SELECT * FROM t WHERE a = ?1LIMIT 15", 10, 2, SQLITE),
        "SELECT * FROM t WHERE a = ?1 LIMIT 5 OFFSET 10"
    );
}

#[test]
fn test_build_paginated_query_pages_a_bracket_quoted_name_with_nothing_to_misread() {
    // These page with or without the bracket rule.
    assert_eq!(
        build_paginated_query_for("SELECT [n] FROM [t] ORDER BY [n] LIMIT 15", 10, 2, SQLITE),
        "SELECT [n] FROM [t] ORDER BY [n] LIMIT 5 OFFSET 10"
    );
    assert_eq!(
        build_paginated_query_for(
            "SELECT n AS [Price (USD)] FROM t ORDER BY n -- first rows",
            10,
            2,
            SQLITE
        ),
        "SELECT n AS [Price (USD)] FROM t ORDER BY n -- first rows\nLIMIT 11 OFFSET 10"
    );
    assert_eq!(
        build_paginated_query_for("SELECT n AS [my limit x] FROM t ORDER BY n", 10, 2, SQLITE),
        "SELECT n AS [my limit x] FROM t ORDER BY n LIMIT 11 OFFSET 10"
    );
    // The names of the tests above, in double quotes.
    assert!(!has_unread_row_limit(
        "SELECT n AS \"my limit x\" FROM t ORDER BY n",
        SQLITE
    ));
    assert_eq!(
        build_paginated_query_for(
            "SELECT n AS \"it's\" FROM t ORDER BY n LIMIT 15",
            10,
            1,
            SQLITE
        ),
        "SELECT n AS \"it's\" FROM t ORDER BY n LIMIT 11 OFFSET 0"
    );
    assert_eq!(
        build_paginated_query_for(
            "SELECT n AS \"it's\" FROM t ORDER BY n -- first rows",
            10,
            2,
            SQLITE
        ),
        "SELECT n AS \"it's\" FROM t ORDER BY n -- first rows\nLIMIT 11 OFFSET 10"
    );
}

#[test]
fn test_build_paginated_query_reads_a_bracket_or_question_mark_inside_other_quoting_as_text() {
    // A `[` or `?` inside a string, a quoted name or a comment opens nothing.
    for body in [
        "SELECT n, '[x' AS s FROM t ORDER BY n",
        "SELECT n, '?' AS s FROM t ORDER BY n",
        "SELECT n AS \"a[b\" FROM t ORDER BY n",
        "SELECT n AS `a[b` FROM t ORDER BY n",
        "SELECT n -- [x\nFROM t ORDER BY n",
        "SELECT n /* [x ? */ FROM t ORDER BY n",
        "SELECT * FROM (SELECT n, '[x' AS s FROM t) ORDER BY 1",
    ] {
        assert_eq!(
            build_paginated_query_for(&format!("{body} LIMIT 15"), 10, 2, SQLITE),
            format!("{body} LIMIT 5 OFFSET 10"),
            "{body}"
        );
        assert!(!has_unread_row_limit(body, SQLITE), "{body}");
    }
}

#[test]
fn test_ends_in_unclosed_block_comment() {
    // SQLite reads a `/*` with no `*/` as a comment up to the end of the
    // statement.
    for q in [
        "SELECT n FROM t ORDER BY n /* note",
        "SELECT n FROM t ORDER BY n /* a */ /* b",
        "SELECT n FROM t ORDER BY n LIMIT 5 /* note",
        "SELECT n AS [a] FROM t /* [note",
        "SELECT n FROM t /*",
    ] {
        assert!(ends_in_unclosed_block_comment(q, SQLITE), "{q}");
    }
    // Closed, or not a comment at all.
    for q in [
        "SELECT n FROM t ORDER BY n",
        "SELECT n FROM t ORDER BY n /* note */",
        "SELECT n FROM t /* a */ ORDER BY n",
        "SELECT n FROM t ORDER BY n -- /* note",
        "SELECT n, '/* note' AS s FROM t",
        "SELECT n AS \"/* note\" FROM t",
        "SELECT n AS [a/*b] FROM t ORDER BY n",
    ] {
        assert!(!ends_in_unclosed_block_comment(q, SQLITE), "{q}");
    }
}

#[test]
fn test_build_paginated_query_reads_a_sqlite_parameter_suffix_as_one_token() {
    // SQLite reads `$name(text)` as one parameter. The Tcl-style suffix runs
    // to its `)` and its text is not SQL, so a `[`, a quote or a parenthesis
    // in it opens nothing.
    for parameter in [
        "$x([)", "$1([)", ":x([)", "@x([)", "$a::b([)", "$x(')", "$x(\")", "$x(()",
    ] {
        let q = format!("SELECT n, {parameter} AS v FROM t ORDER BY n LIMIT 15");
        assert_eq!(
            build_paginated_query_for(&q, 10, 2, SQLITE),
            format!("SELECT n, {parameter} AS v FROM t ORDER BY n LIMIT 5 OFFSET 10"),
            "{q}"
        );
        assert!(!has_unread_row_limit(&q, SQLITE), "{q}");
    }
    // Inside a parenthesized group, and before a trailing comment.
    assert_eq!(
        build_paginated_query_for(
            "SELECT n FROM t WHERE n > coalesce($x([), 0) ORDER BY n LIMIT 15",
            10,
            1,
            SQLITE
        ),
        "SELECT n FROM t WHERE n > coalesce($x([), 0) ORDER BY n LIMIT 11 OFFSET 0"
    );
    assert_eq!(
        build_paginated_query_for("SELECT n, $x([) AS v FROM t ORDER BY n -- c", 10, 2, SQLITE),
        "SELECT n, $x([) AS v FROM t ORDER BY n -- c\nLIMIT 11 OFFSET 10"
    );
}

#[test]
fn test_returns_result_set_reads_a_sqlite_parameter_suffix_as_one_token() {
    // The RETURNING clause after a parameter with a suffix is the
    // statement's own.
    assert!(returns_result_set(
        "INSERT INTO t VALUES ($a([)) RETURNING id"
    ));
    assert!(returns_result_set("UPDATE t SET x = $a(') RETURNING x"));
}

#[test]
fn test_build_paginated_query_pages_a_parameter_with_nothing_to_misread() {
    // `a$b` is a name, so `a$b(1)` is a function call. A parameter with no
    // suffix, or with plain text in it, already pages.
    for expression in ["a$b(1)", "$x", "$x(a)", ":x", "@x", "$a::b", "$a::b(c)"] {
        let q = format!("SELECT n, {expression} AS v FROM t ORDER BY n LIMIT 15");
        assert_eq!(
            build_paginated_query_for(&q, 10, 2, SQLITE),
            format!("SELECT n, {expression} AS v FROM t ORDER BY n LIMIT 5 OFFSET 10"),
            "{q}"
        );
    }
    // The word inside a suffix is not the clause.
    assert!(!returns_result_set("UPDATE t SET x = $a(RETURNING)"));
}

#[test]
fn test_build_paginated_query_reads_a_long_sqlite_parameter_name() {
    // A name with many `::` parts is read once, however long it is.
    let parameter = format!("$a{}", "::b".repeat(2_000));
    let q = format!("SELECT n, {parameter} AS v FROM t ORDER BY n LIMIT 15");
    assert_eq!(
        build_paginated_query_for(&q, 10, 2, SQLITE),
        format!("SELECT n, {parameter} AS v FROM t ORDER BY n LIMIT 5 OFFSET 10")
    );
    assert!(!has_unread_row_limit(&q, SQLITE));
}

#[test]
fn test_build_paginated_query_no_user_limit() {
    let q = "SELECT o.id FROM orders o ORDER BY o.created_at DESC";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(
        result,
        "SELECT o.id FROM orders o ORDER BY o.created_at DESC LIMIT 101 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_strips_trailing_semicolon() {
    let q = "SELECT DATABASE() AS current_db;";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT DATABASE() AS current_db LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_strips_trailing_semicolon_with_whitespace() {
    let q = "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_NAME;   ";
    let result = build_paginated_query(q, 50, 1);
    assert_eq!(
        result,
        "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_NAME LIMIT 51 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_strips_semicolon_before_line_comment() {
    let q = "SELECT DATABASE() AS current_db; -- current schema";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT DATABASE() AS current_db LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_strips_semicolon_before_hash_comment() {
    let q = "SELECT DATABASE() AS current_db; # current schema";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT DATABASE() AS current_db LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_strips_semicolon_before_block_comment() {
    let q = "SELECT DATABASE() AS current_db; /* current schema */";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT DATABASE() AS current_db LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_keeps_line_comment_marker_inside_string() {
    let q = "SELECT '--'; -- trailing comment";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT '--' LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_keeps_line_comment_marker_after_backslash_quote() {
    let q = r"SELECT 'it\'s -- not a comment'; -- trailing comment";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, r"SELECT 'it\'s -- not a comment' LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_preserves_newline_after_inline_comment_before_semicolon() {
    let q = "SELECT 1 -- inline comment\n;";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT 1 -- inline comment\nLIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_preserves_trailing_line_comment_without_semicolon() {
    let q = "SELECT 1 -- inline comment";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT 1 -- inline comment\nLIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_preserves_trailing_hash_comment_without_semicolon() {
    let q = "SELECT 1 # inline comment";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT 1 # inline comment\nLIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_honors_user_limit_before_trailing_line_comment() {
    let q = "SELECT * FROM t ORDER BY id LIMIT 50 -- cap";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 0");
}

#[test]
fn test_build_paginated_query_honors_user_limit_before_trailing_hash_comment() {
    let q = "SELECT * FROM t ORDER BY id LIMIT 50 # cap";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 0");
}

#[test]
fn test_build_paginated_query_honors_user_limit_offset_before_trailing_comment() {
    let q = "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 10 -- cap";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 10");
}

#[test]
fn test_build_paginated_query_honors_user_limit_after_backslash_quoted_string() {
    let q = r"SELECT 'it\'s LIMIT 5' AS label FROM t LIMIT 50 -- cap";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(
        result,
        r"SELECT 'it\'s LIMIT 5' AS label FROM t LIMIT 50 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_honors_user_limit_after_quoted_parenthesis_in_parens() {
    // A parenthesis inside a double-quoted or backtick-quoted string within
    // `(...)` used to end (or never end) the group, so the user's LIMIT was
    // not found and a second LIMIT was appended.
    for (q, expected) in [
        (
            r#"SELECT CONCAT(name, ")") FROM t LIMIT 5"#,
            r#"SELECT CONCAT(name, ")") FROM t LIMIT 5 OFFSET 0"#,
        ),
        (
            r#"SELECT * FROM t WHERE c IN ("(") LIMIT 5"#,
            r#"SELECT * FROM t WHERE c IN ("(") LIMIT 5 OFFSET 0"#,
        ),
        (
            "SELECT * FROM t WHERE c IN (`a)`) LIMIT 5",
            "SELECT * FROM t WHERE c IN (`a)`) LIMIT 5 OFFSET 0",
        ),
        (
            r#"SELECT * FROM (SELECT "a)""b" FROM t) s LIMIT 5 OFFSET 2"#,
            r#"SELECT * FROM (SELECT "a)""b" FROM t) s LIMIT 5 OFFSET 2"#,
        ),
    ] {
        assert_eq!(build_paginated_query(q, 100, 1), expected, "{q}");
        assert_eq!(
            build_paginated_query_for(q, 100, 1, POSTGRES_SQLITE),
            expected,
            "{q}"
        );
    }
}

#[test]
fn test_build_paginated_query_reads_backslash_escapes_in_parens_by_dialect() {
    // MySQL: `\"` and `\'` escape the quote, so the string goes on to the real
    // closing quote and the group ends at the real `)`.
    for q in [
        r#"SELECT CONCAT("a\"b", name) FROM t LIMIT 5"#,
        r"SELECT CONCAT('it\'s', name) FROM t LIMIT 5",
        r#"SELECT CONCAT("a)\"b", name) FROM t LIMIT 5"#,
    ] {
        let expected = q.replace("LIMIT 5", "LIMIT 5 OFFSET 0");
        assert_eq!(build_paginated_query_for(q, 100, 1, MYSQL), expected, "{q}");
    }
    // PostgreSQL and SQLite: a backslash is an ordinary character, so `'a\'`
    // is a whole string and the `)` after it closes the group.
    let q = r"SELECT * FROM t WHERE c IN ('a\') LIMIT 5";
    assert_eq!(
        build_paginated_query_for(q, 100, 1, POSTGRES_SQLITE),
        r"SELECT * FROM t WHERE c IN ('a\') LIMIT 5 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_honors_mysql_limit_without_backslash_escapes() {
    let rules = ScanRules {
        backslash_escapes: false,
        ..MYSQL
    };
    assert_eq!(
        build_paginated_query_for(r"SELECT LENGTH('a\') LIMIT 5", 100, 1, rules),
        r"SELECT LENGTH('a\') LIMIT 5 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_skips_postgres_dollar_quotes() {
    // A quote, parenthesis or LIMIT inside a dollar-quoted string is data, so
    // the user's own LIMIT is still found and no second LIMIT is appended.
    for q in [
        r#"SELECT length($$a"b$$) LIMIT 5"#,
        "SELECT length($$a)b$$) LIMIT 5",
        r#"SELECT length($fn$a"b$fn$) LIMIT 5"#,
        "SELECT $$ LIMIT 1 $$ AS s LIMIT 5",
        "SELECT ($tag$ $$ ) $tag$) LIMIT 5",
    ] {
        let expected = q.replace(" LIMIT 5", " LIMIT 5 OFFSET 0");
        assert_eq!(
            build_paginated_query_for(q, 100, 1, POSTGRES),
            expected,
            "{q}"
        );
    }
    // `$1` is a parameter and `a$b` an identifier, not dollar quotes.
    assert_eq!(
        build_paginated_query_for("SELECT * FROM t WHERE id = $1 LIMIT 5", 100, 1, POSTGRES),
        "SELECT * FROM t WHERE id = $1 LIMIT 5 OFFSET 0"
    );
    assert_eq!(
        build_paginated_query_for("SELECT a$b$ FROM t LIMIT 5", 100, 1, POSTGRES),
        "SELECT a$b$ FROM t LIMIT 5 OFFSET 0"
    );
    // In MySQL `$` belongs to identifiers: `$$` is no quote there.
    assert_eq!(
        build_paginated_query_for("SELECT a$$b FROM t LIMIT 5", 100, 1, MYSQL),
        "SELECT a$$b FROM t LIMIT 5 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_keeps_sqlite_dollar_parameter() {
    assert_eq!(
        build_paginated_query_for("SELECT $tag$ LIMIT 5", 100, 1, SQLITE),
        "SELECT $tag$ LIMIT 5 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_keeps_mysql_minus_expression() {
    let q = "SELECT 1--2;";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT 1--2 LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_keeps_hash_marker_inside_string() {
    let q = "SELECT '# not a comment'; # trailing comment";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT '# not a comment' LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_keeps_block_comment_marker_inside_string() {
    let q = "SELECT '/* not a comment */'; /* trailing comment */";
    let result = build_paginated_query(q, 1, 1);
    assert_eq!(result, "SELECT '/* not a comment */' LIMIT 2 OFFSET 0");
}

#[test]
fn test_build_paginated_query_keeps_locking_clause_last() {
    // MySQL accepts LIMIT only before FOR UPDATE / LOCK IN SHARE MODE, and a
    // user LIMIT before the clause used to get a second LIMIT after it.
    for (q, expected) in [
        (
            "SELECT * FROM t FOR UPDATE",
            "SELECT * FROM t LIMIT 101 OFFSET 0 FOR UPDATE",
        ),
        (
            "SELECT * FROM t LIMIT 5 FOR UPDATE;",
            "SELECT * FROM t LIMIT 5 OFFSET 0 FOR UPDATE",
        ),
        (
            "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 10 FOR SHARE SKIP LOCKED",
            "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 10 FOR SHARE SKIP LOCKED",
        ),
        (
            "SELECT * FROM a JOIN b ON a.id = b.id FOR UPDATE OF a, b NOWAIT FOR KEY SHARE OF c",
            "SELECT * FROM a JOIN b ON a.id = b.id LIMIT 101 OFFSET 0 FOR UPDATE OF a, b NOWAIT FOR KEY SHARE OF c",
        ),
        (
            "SELECT * FROM t FOR NO KEY UPDATE -- lock",
            "SELECT * FROM t LIMIT 101 OFFSET 0 FOR NO KEY UPDATE",
        ),
        (
            "SELECT * FROM t LOCK IN SHARE MODE",
            "SELECT * FROM t LIMIT 101 OFFSET 0 LOCK IN SHARE MODE",
        ),
    ] {
        assert_eq!(build_paginated_query(q, 100, 1), expected, "{q}");
    }
    // A FOR that is not a locking clause is left alone.
    assert_eq!(
        build_paginated_query("SELECT 'FOR UPDATE' AS x FROM t", 100, 1),
        "SELECT 'FOR UPDATE' AS x FROM t LIMIT 101 OFFSET 0"
    );
    assert_eq!(
        build_paginated_query_for(
            "SELECT * FROM t WHERE x IN (SELECT y FROM u FOR UPDATE)",
            100,
            1,
            POSTGRES_SQLITE,
        ),
        "SELECT * FROM t WHERE x IN (SELECT y FROM u FOR UPDATE) LIMIT 101 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_reads_limit_after_locking_clause() {
    // PostgreSQL accepts LIMIT/OFFSET after the locking clause. The `OF` table
    // list used to take `LIMIT 5` as table names, which gave two limits.
    for (q, expected) in [
        (
            "SELECT * FROM orders FOR UPDATE OF orders LIMIT 5",
            "SELECT * FROM orders FOR UPDATE OF orders LIMIT 5 OFFSET 0",
        ),
        (
            "SELECT * FROM orders FOR SHARE OF orders, items OFFSET 3 LIMIT 5",
            "SELECT * FROM orders FOR SHARE OF orders, items LIMIT 5 OFFSET 3",
        ),
        (
            "SELECT * FROM orders FOR UPDATE LIMIT 5",
            "SELECT * FROM orders FOR UPDATE LIMIT 5 OFFSET 0",
        ),
    ] {
        assert_eq!(
            build_paginated_query_for(q, 100, 1, POSTGRES_SQLITE),
            expected,
            "{q}"
        );
    }
}

#[test]
fn test_build_paginated_query_honors_user_limit_before_trailing_semicolon() {
    let q = "SELECT * FROM t ORDER BY id LIMIT 50;";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 0");
}

#[test]
fn test_build_paginated_query_honors_user_limit_offset_before_trailing_semicolon() {
    let q = "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 10;";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 10");
}

#[test]
fn test_strip_limit_offset_comma_form() {
    for q in [
        "SELECT * FROM t ORDER BY id LIMIT 5, 10",
        "SELECT * FROM t ORDER BY id LIMIT 5,10",
        "SELECT * FROM t ORDER BY id LIMIT 5 , 10",
        "SELECT * FROM t ORDER BY id LIMIT 5 ,10",
    ] {
        assert_eq!(strip_limit_offset(q), "SELECT * FROM t ORDER BY id", "{q}");
    }
}

#[test]
fn test_build_paginated_query_honors_comma_form_limit() {
    // MySQL/SQLite `LIMIT <offset>, <count>`: 10 rows after the first 5.
    let q = "SELECT * FROM t ORDER BY id LIMIT 5, 10";
    assert_eq!(
        build_paginated_query(q, 100, 1),
        "SELECT * FROM t ORDER BY id LIMIT 10 OFFSET 5"
    );
    let q = "SELECT * FROM t ORDER BY id LIMIT 20,250;";
    assert_eq!(
        build_paginated_query(q, 100, 2),
        "SELECT * FROM t ORDER BY id LIMIT 101 OFFSET 120"
    );
}

#[test]
fn test_build_paginated_query_ignores_comma_limit_in_subquery() {
    let q = "SELECT * FROM (SELECT * FROM t LIMIT 5, 10) s";
    assert_eq!(
        build_paginated_query(q, 100, 1),
        "SELECT * FROM (SELECT * FROM t LIMIT 5, 10) s LIMIT 101 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_honors_postgres_row_limit_forms() {
    // PostgreSQL accepts OFFSET before LIMIT, `LIMIT ALL`, `OFFSET <n> ROWS`
    // and the standard `FETCH FIRST`; leaving any of them in place next to
    // the appended LIMIT is a syntax error.
    for (q, page_1, page_2) in [
        (
            "SELECT * FROM t OFFSET 10 LIMIT 5",
            "SELECT * FROM t LIMIT 5 OFFSET 10",
            "SELECT * FROM t LIMIT 3 OFFSET 12",
        ),
        (
            "SELECT * FROM t LIMIT ALL",
            "SELECT * FROM t LIMIT 101 OFFSET 0",
            "SELECT * FROM t LIMIT 3 OFFSET 2",
        ),
        (
            "SELECT * FROM t LIMIT ALL OFFSET 10",
            "SELECT * FROM t LIMIT 101 OFFSET 10",
            "SELECT * FROM t LIMIT 3 OFFSET 12",
        ),
        (
            "SELECT * FROM t OFFSET 10 ROWS",
            "SELECT * FROM t LIMIT 101 OFFSET 10",
            "SELECT * FROM t LIMIT 3 OFFSET 12",
        ),
        (
            "SELECT * FROM t ORDER BY id FETCH FIRST 5 ROWS ONLY",
            "SELECT * FROM t ORDER BY id LIMIT 5 OFFSET 0",
            "SELECT * FROM t ORDER BY id LIMIT 3 OFFSET 2",
        ),
        (
            "SELECT * FROM t OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY;",
            "SELECT * FROM t LIMIT 5 OFFSET 10",
            "SELECT * FROM t LIMIT 3 OFFSET 12",
        ),
        (
            "select * from t fetch first row only",
            "select * from t LIMIT 1 OFFSET 0",
            "select * from t LIMIT 0 OFFSET 2",
        ),
    ] {
        assert_eq!(build_paginated_query(q, 100, 1), page_1, "{q}");
        assert_eq!(build_paginated_query(q, 2, 2), page_2, "{q}");
    }
}

#[test]
fn test_build_paginated_query_ignores_quotes_in_comments() {
    // An apostrophe or parenthesis in a comment must not hide the user's
    // LIMIT, or a second LIMIT is appended after it.
    for (q, expected) in [
        (
            "SELECT * FROM t -- don't page\nLIMIT 5",
            "SELECT * FROM t -- don't page\nLIMIT 5 OFFSET 0",
        ),
        (
            "SELECT * FROM t /* it's here */ LIMIT 5 OFFSET 2",
            "SELECT * FROM t /* it's here */\nLIMIT 5 OFFSET 2",
        ),
        (
            "SELECT * FROM t WHERE id IN (1, 2 /* (3? it's gone */) LIMIT 5",
            "SELECT * FROM t WHERE id IN (1, 2 /* (3? it's gone */) LIMIT 5 OFFSET 0",
        ),
        (
            "SELECT * FROM (\n  SELECT * FROM t -- user's rows\n) s LIMIT 5",
            "SELECT * FROM (\n  SELECT * FROM t -- user's rows\n) s LIMIT 5 OFFSET 0",
        ),
        (
            "SELECT 1 AS x-- it's\nLIMIT 5",
            "SELECT 1 AS x-- it's\nLIMIT 5 OFFSET 0",
        ),
    ] {
        assert_eq!(build_paginated_query(q, 100, 1), expected, "{q}");
    }
    // `--` followed by text is not a comment in MySQL, and a quote in a
    // string is still a string.
    assert_eq!(
        build_paginated_query("SELECT '-- x' FROM t LIMIT 5", 100, 1),
        "SELECT '-- x' FROM t LIMIT 5 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_for_skips_comments_by_dialect() {
    // PostgreSQL and SQLite: `--` needs no space after it.
    let q = "SELECT * FROM orders --don't page\nLIMIT 5";
    assert_eq!(
        build_paginated_query_for(q, 100, 1, POSTGRES_SQLITE),
        "SELECT * FROM orders --don't page\nLIMIT 5 OFFSET 0"
    );
    let q = "SELECT data #>> '{a}' FROM t -- it's\nLIMIT 5";
    assert_eq!(
        build_paginated_query_for(q, 100, 1, POSTGRES_SQLITE),
        "SELECT data #>> '{a}' FROM t -- it's\nLIMIT 5 OFFSET 0"
    );
    // MySQL: `5--3` is arithmetic, and `#` starts a comment.
    let q = "SELECT 5--3 AS x FROM t LIMIT 5";
    assert_eq!(
        build_paginated_query_for(q, 100, 1, MYSQL),
        "SELECT 5--3 AS x FROM t LIMIT 5 OFFSET 0"
    );
    let q = "SELECT * FROM t # don't page\nLIMIT 5";
    assert_eq!(
        build_paginated_query_for(q, 100, 1, MYSQL),
        "SELECT * FROM t # don't page\nLIMIT 5 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_replaces_user_limit() {
    let q = "SELECT * FROM t ORDER BY id LIMIT 50";
    let result = build_paginated_query(q, 100, 1);
    // User wanted 50 rows. page_size=100, so remaining=50, fetch = min(50, 101) = 50
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 50 OFFSET 0");
}

#[test]
fn test_build_paginated_query_user_limit_second_page() {
    let q = "SELECT * FROM t ORDER BY id LIMIT 250";
    let result = build_paginated_query(q, 100, 2);
    // offset=100, remaining=150, fetch = min(150, 101) = 101
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 101 OFFSET 100");
}

#[test]
fn test_build_paginated_query_user_limit_exhausted() {
    let q = "SELECT * FROM t LIMIT 50";
    let result = build_paginated_query(q, 100, 2);
    // offset=100, remaining=0 (50-100 saturates to 0), fetch = min(0, 101) = 0
    assert_eq!(result, "SELECT * FROM t LIMIT 0 OFFSET 100");
}

#[test]
fn test_build_paginated_query_table_name_contains_limit() {
    let q = "SELECT * FROM tapp_appointment_message_event_limit ORDER BY id";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(
        result,
        "SELECT * FROM tapp_appointment_message_event_limit ORDER BY id LIMIT 101 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_table_name_contains_limit_with_user_limit() {
    let q = "SELECT * FROM tapp_appointment_message_event_limit ORDER BY id LIMIT 10";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(
        result,
        "SELECT * FROM tapp_appointment_message_event_limit ORDER BY id LIMIT 10 OFFSET 0"
    );
}

#[test]
fn test_extract_user_offset_present() {
    assert_eq!(
        super::extract_user_offset("SELECT * FROM t LIMIT 1 OFFSET 1"),
        Some(1)
    );
}

#[test]
fn test_extract_user_offset_only_offset() {
    assert_eq!(
        super::extract_user_offset("SELECT * FROM t ORDER BY id OFFSET 5"),
        Some(5)
    );
}

#[test]
fn test_extract_user_offset_absent() {
    assert_eq!(super::extract_user_offset("SELECT * FROM t LIMIT 50"), None);
}

#[test]
fn test_build_paginated_query_preserves_user_offset() {
    // Regression for #273: `LIMIT 1 OFFSET 1` must keep OFFSET 1 on page 1,
    // not collapse to OFFSET 0 (which returned the 1st row instead of the 2nd).
    let q = "SELECT DISTINCT salary FROM employees ORDER BY salary DESC LIMIT 1 OFFSET 1";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(
        result,
        "SELECT DISTINCT salary FROM employees ORDER BY salary DESC LIMIT 1 OFFSET 1"
    );
}

#[test]
fn test_build_paginated_query_user_offset_no_limit() {
    let q = "SELECT * FROM t ORDER BY id OFFSET 5";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 101 OFFSET 5");
}

#[test]
fn test_build_paginated_query_user_offset_second_page() {
    // page offset (100) is added on top of the user's OFFSET (5).
    let q = "SELECT * FROM t ORDER BY id OFFSET 5";
    let result = build_paginated_query(q, 100, 2);
    assert_eq!(result, "SELECT * FROM t ORDER BY id LIMIT 101 OFFSET 105");
}

#[test]
fn test_build_paginated_query_subquery_with_limit() {
    let q = "SELECT * FROM (SELECT id FROM t ORDER BY id LIMIT 100) sub ORDER BY id LIMIT 5";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(
        result,
        "SELECT * FROM (SELECT id FROM t ORDER BY id LIMIT 100) sub ORDER BY id LIMIT 5 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_with_leading_comments() {
    let q = "-- header\nSELECT * FROM t ORDER BY id";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(
        result,
        "-- header\nSELECT * FROM t ORDER BY id LIMIT 101 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_multiline_comments_with_user_limit() {
    // Leading-comment newlines must survive `strip_limit_offset` so the
    // appended `LIMIT … OFFSET …` lands on its own line rather than
    // being swallowed into the `--` header as comment text.
    let q = "-- ============\n-- title\n-- ============\n\nSELECT * FROM t ORDER BY id LIMIT 50";
    let result = build_paginated_query(q, 100, 1);
    assert_eq!(
        result,
        "-- ============\n-- title\n-- ============\n\nSELECT * FROM t ORDER BY id LIMIT 50 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_for_postgres_keeps_hash_operators_and_strips_semicolon() {
    let with_limit = "SELECT data #>> '{a}' FROM t LIMIT 5";
    assert_eq!(
        build_paginated_query_for(with_limit, 100, 1, POSTGRES_SQLITE),
        "SELECT data #>> '{a}' FROM t LIMIT 5 OFFSET 0"
    );

    let with_semicolon = "SELECT data #>> '{a}' FROM t;";
    assert_eq!(
        build_paginated_query_for(with_semicolon, 100, 1, POSTGRES_SQLITE),
        "SELECT data #>> '{a}' FROM t LIMIT 101 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_for_postgres_sqlite_handles_unspaced_dash_comments() {
    let trailing_comment = "SELECT * FROM t --note";
    assert_eq!(
        build_paginated_query_for(trailing_comment, 100, 1, POSTGRES_SQLITE),
        "SELECT * FROM t --note\nLIMIT 101 OFFSET 0"
    );

    let with_limit = "SELECT * FROM t LIMIT 5 --note";
    assert_eq!(
        build_paginated_query_for(with_limit, 100, 1, POSTGRES_SQLITE),
        "SELECT * FROM t LIMIT 5 OFFSET 0"
    );

    let with_semicolon = "SELECT * FROM t; --note";
    assert_eq!(
        build_paginated_query_for(with_semicolon, 100, 1, POSTGRES_SQLITE),
        "SELECT * FROM t LIMIT 101 OFFSET 0"
    );
}

#[test]
fn test_build_paginated_query_for_postgres_sqlite_string_ending_in_backslash() {
    let like_escape = r"SELECT id FROM files WHERE name LIKE '%\_%' ESCAPE '\' ORDER BY id LIMIT 3";
    assert_eq!(
        build_paginated_query_for(like_escape, 500, 1, POSTGRES_SQLITE),
        r"SELECT id FROM files WHERE name LIKE '%\_%' ESCAPE '\' ORDER BY id LIMIT 3 OFFSET 0"
    );

    let path = r"SELECT id FROM files WHERE dir = 'C:\' ORDER BY id LIMIT 2;";
    assert_eq!(
        build_paginated_query_for(path, 500, 1, POSTGRES_SQLITE),
        r"SELECT id FROM files WHERE dir = 'C:\' ORDER BY id LIMIT 2 OFFSET 0"
    );

    let trailing_comment = r"SELECT id FROM files WHERE dir <> 'C:\' ORDER BY id -- skip the root";
    assert_eq!(
        build_paginated_query_for(trailing_comment, 5, 2, POSTGRES_SQLITE),
        "SELECT id FROM files WHERE dir <> 'C:\\' ORDER BY id -- skip the root\nLIMIT 6 OFFSET 5"
    );

    let e_string = r"SELECT E'it\'s LIMIT 5' FROM t LIMIT 50 -- cap";
    assert_eq!(
        build_paginated_query_for(e_string, 100, 1, POSTGRES_SQLITE),
        r"SELECT E'it\'s LIMIT 5' FROM t LIMIT 50 OFFSET 0"
    );

    let comment_after_backslash = "SELECT id FROM files WHERE dir = 'C:\\' -- don't page\nLIMIT 4";
    assert_eq!(
        build_paginated_query_for(comment_after_backslash, 100, 1, POSTGRES_SQLITE),
        "SELECT id FROM files WHERE dir = 'C:\\' -- don't page\nLIMIT 4 OFFSET 0"
    );

    let continued_e_string = "SELECT E'a'\n'it\\'s' LIMIT 5";
    assert_eq!(
        build_paginated_query_for(continued_e_string, 100, 1, POSTGRES_SQLITE),
        "SELECT E'a'\n'it\\'s' LIMIT 5 OFFSET 0"
    );

    let continued_e_string_comment = "SELECT E'a'\n'b\\'' -- it's\nLIMIT 5";
    assert_eq!(
        build_paginated_query_for(continued_e_string_comment, 100, 1, POSTGRES_SQLITE),
        "SELECT E'a'\n'b\\'' -- it's\nLIMIT 5 OFFSET 0"
    );

    let continued_e_string_line_comment =
        "SELECT id, E'a' -- note\n'b\\'' AS s FROM files ORDER BY id LIMIT 5";
    assert_eq!(
        build_paginated_query_for(continued_e_string_line_comment, 100, 1, POSTGRES_SQLITE),
        "SELECT id, E'a' -- note\n'b\\'' AS s FROM files ORDER BY id LIMIT 5 OFFSET 0"
    );

    let continued_e_string_cr = "SELECT E'a'\r'it\\'s' LIMIT 5";
    assert_eq!(
        build_paginated_query_for(continued_e_string_cr, 100, 1, POSTGRES_SQLITE),
        "SELECT E'a'\r'it\\'s' LIMIT 5 OFFSET 0"
    );

    let same_line_is_not_continued = r"SELECT E'a', 'C:\' FROM t LIMIT 5";
    assert_eq!(
        build_paginated_query_for(same_line_is_not_continued, 100, 1, POSTGRES_SQLITE),
        r"SELECT E'a', 'C:\' FROM t LIMIT 5 OFFSET 0"
    );

    let plain_then_plain = "SELECT 'a'\n'C:\\' FROM t LIMIT 5";
    assert_eq!(
        build_paginated_query_for(plain_then_plain, 100, 1, POSTGRES_SQLITE),
        "SELECT 'a'\n'C:\\' FROM t LIMIT 5 OFFSET 0"
    );
}

#[test]
fn test_is_e_string() {
    let at_quote = |sql: &str| {
        let chars: Vec<(usize, char)> = sql.char_indices().collect();
        let i = chars.iter().position(|&(_, ch)| ch == '\'').unwrap();
        super::query::is_e_string(&chars, i)
    };
    assert!(at_quote(r"E'a\'b'"));
    assert!(at_quote(r"SELECT e'a\'b'"));
    assert!(at_quote(r"WHERE x=E'\n'"));
    assert!(at_quote(r"(E'\t')"));
    assert!(!at_quote(r"ESCAPE'\'"));
    assert!(!at_quote(r"name'x'"));
    assert!(!at_quote(r"col_e'x'"));
    assert!(!at_quote("'plain'"));
}

#[test]
fn test_build_paginated_query_for_mysql_preserves_hash_and_spaced_dash_comments() {
    assert_eq!(
        build_paginated_query_for("SELECT * FROM t # note", 100, 1, MYSQL),
        "SELECT * FROM t # note\nLIMIT 101 OFFSET 0"
    );
    assert_eq!(
        build_paginated_query_for("SELECT 1--2;", 1, 1, MYSQL),
        "SELECT 1--2 LIMIT 2 OFFSET 0"
    );
}

#[test]
fn test_strip_limit_offset_preserves_leading_comments() {
    assert_eq!(
        strip_limit_offset("-- header\nSELECT * FROM t LIMIT 10"),
        "-- header\nSELECT * FROM t"
    );
    assert_eq!(
        strip_limit_offset("-- l1\n-- l2\nSELECT * FROM t"),
        "-- l1\n-- l2\nSELECT * FROM t"
    );
}

#[test]
fn test_encode_blob_full_preserves_all_data() {
    // 8KB of data — encode_blob would truncate, encode_blob_full must not
    let data: Vec<u8> = (0u8..=255u8).cycle().take(8192).collect();
    let wire = encode_blob_full(&data);
    let decoded = decode_blob_wire_format(&wire, DEFAULT_MAX_BLOB_SIZE)
        .expect("should decode full wire format");
    assert_eq!(decoded.len(), 8192);
    assert_eq!(decoded, data);
}

#[test]
fn test_encode_blob_full_small_data_matches_encode_blob() {
    // For data smaller than MAX_BLOB_PREVIEW_SIZE both functions must produce
    // identical output since no truncation occurs.
    let data = b"small payload";
    assert_eq!(encode_blob_full(data), encode_blob(data));
}

#[test]
fn test_encode_blob_full_roundtrip_large() {
    // Simulate a real file upload: 50KB of pseudo-random data
    let data: Vec<u8> = (0..50_000).map(|i| (i % 256) as u8).collect();
    let wire = encode_blob_full(&data);

    // Wire format header must report the real size
    assert!(wire.starts_with(&format!("BLOB:{}:", data.len())));

    // Round-trip through decode must yield identical bytes
    let decoded = decode_blob_wire_format(&wire, DEFAULT_MAX_BLOB_SIZE)
        .expect("should decode 50KB wire format");
    assert_eq!(decoded, data);
}

#[test]
fn test_i64_to_json_small_values_stay_numbers() {
    assert_eq!(i64_to_json(0), serde_json::json!(0));
    assert_eq!(i64_to_json(42), serde_json::json!(42));
    assert_eq!(i64_to_json(-42), serde_json::json!(-42));
    assert_eq!(i64_to_json(1_000_000), serde_json::json!(1_000_000));
}

#[test]
fn test_i64_to_json_at_safe_boundary_stays_number() {
    assert_eq!(
        i64_to_json(JS_MAX_SAFE_INTEGER),
        serde_json::json!(JS_MAX_SAFE_INTEGER)
    );
    assert_eq!(
        i64_to_json(-JS_MAX_SAFE_INTEGER),
        serde_json::json!(-JS_MAX_SAFE_INTEGER)
    );
}

#[test]
fn test_i64_to_json_above_safe_becomes_string() {
    // The snowflake id from issue #210 — it must come back exactly.
    let snowflake: i64 = 844_197_938_335_842_304;
    assert_eq!(
        i64_to_json(snowflake),
        serde_json::Value::String("844197938335842304".to_string())
    );

    // One past the safe boundary on both sides.
    assert_eq!(
        i64_to_json(JS_MAX_SAFE_INTEGER + 1),
        serde_json::Value::String("9007199254740992".to_string())
    );
    assert_eq!(
        i64_to_json(-JS_MAX_SAFE_INTEGER - 1),
        serde_json::Value::String("-9007199254740992".to_string())
    );

    // Extremes of i64.
    assert_eq!(
        i64_to_json(i64::MAX),
        serde_json::Value::String(i64::MAX.to_string())
    );
    assert_eq!(
        i64_to_json(i64::MIN),
        serde_json::Value::String(i64::MIN.to_string())
    );
}

#[test]
fn test_u64_to_json_small_values_stay_numbers() {
    assert_eq!(u64_to_json(0), serde_json::json!(0));
    assert_eq!(u64_to_json(123), serde_json::json!(123));
}

#[test]
fn test_u64_to_json_at_safe_boundary_stays_number() {
    assert_eq!(
        u64_to_json(JS_MAX_SAFE_UINT),
        serde_json::json!(JS_MAX_SAFE_UINT)
    );
}

#[test]
fn test_u64_to_json_above_safe_becomes_string() {
    assert_eq!(
        u64_to_json(JS_MAX_SAFE_UINT + 1),
        serde_json::Value::String("9007199254740992".to_string())
    );
    assert_eq!(
        u64_to_json(u64::MAX),
        serde_json::Value::String(u64::MAX.to_string())
    );
}

#[test]
fn test_parse_unsafe_bigint_string_ignores_safe_values() {
    // Inside JS safe range — caller should keep these as JSON numbers,
    // not coerce text-looking-like-int into an integer bind.
    assert_eq!(parse_unsafe_bigint_string("42"), None);
    assert_eq!(parse_unsafe_bigint_string("-42"), None);
    assert_eq!(parse_unsafe_bigint_string("0"), None);
    assert_eq!(
        parse_unsafe_bigint_string(&JS_MAX_SAFE_INTEGER.to_string()),
        None
    );
}

#[test]
fn test_parse_unsafe_bigint_string_returns_outside_safe_range() {
    // The snowflake id from issue #210.
    assert_eq!(
        parse_unsafe_bigint_string("844197938335842304"),
        Some(844_197_938_335_842_304)
    );
    assert_eq!(
        parse_unsafe_bigint_string("9007199254740992"),
        Some(JS_MAX_SAFE_INTEGER + 1)
    );
    assert_eq!(
        parse_unsafe_bigint_string("-9007199254740992"),
        Some(-JS_MAX_SAFE_INTEGER - 1)
    );
    assert_eq!(
        parse_unsafe_bigint_string(&i64::MAX.to_string()),
        Some(i64::MAX)
    );
}

#[test]
fn test_parse_unsafe_bigint_string_ignores_non_integer_strings() {
    assert_eq!(parse_unsafe_bigint_string(""), None);
    assert_eq!(parse_unsafe_bigint_string("hello"), None);
    assert_eq!(parse_unsafe_bigint_string("3.14"), None);
    assert_eq!(parse_unsafe_bigint_string("1e10"), None);
    assert_eq!(parse_unsafe_bigint_string("012345678901234567"), None);
    assert_eq!(parse_unsafe_bigint_string("-012345678901234567"), None);
    assert_eq!(parse_unsafe_bigint_string("+12345678901234567"), None);
    // u64 values that overflow i64 stay strings — they exist in MySQL
    // (BIGINT UNSIGNED) but write-back to such columns is rare and the
    // driver-level cast still handles them via implicit conversion.
    assert_eq!(parse_unsafe_bigint_string("18446744073709551615"), None);
}

mod routine_builders {
    use super::super::routines::{
        generic_drop_routine_sql, generic_routine_call_sql, quote_qualified, render_sql_literal,
    };
    use crate::models::RoutineCallArg;

    fn arg(value: Option<&str>, is_raw: bool) -> RoutineCallArg {
        RoutineCallArg {
            name: "p".to_string(),
            mode: "IN".to_string(),
            value: value.map(|v| v.to_string()),
            is_raw,
        }
    }

    #[test]
    fn literal_null_raw_and_quoted() {
        assert_eq!(render_sql_literal(&arg(None, false)), "NULL");
        assert_eq!(render_sql_literal(&arg(Some("42"), true)), "42");
        assert_eq!(render_sql_literal(&arg(Some("a'b"), false)), "'a''b'");
    }

    #[test]
    fn quote_qualified_handles_schema_and_embedded_quotes() {
        assert_eq!(quote_qualified("fn", None, "\""), "\"fn\"");
        assert_eq!(quote_qualified("fn", Some("s"), "\""), "\"s\".\"fn\"");
        assert_eq!(quote_qualified("a\"b", None, "\""), "\"a\"\"b\"");
        assert_eq!(quote_qualified("fn", Some(""), "\""), "\"fn\"");
        assert_eq!(quote_qualified("fn", None, ""), "fn");
    }

    #[test]
    fn a_bracket_quote_closes_with_its_own_character() {
        assert_eq!(quote_qualified("fn", Some("dbo"), "["), "[dbo].[fn]");
        assert_eq!(quote_qualified("a[b]c", None, "["), "[a[b]]c]");
        assert_eq!(
            generic_drop_routine_sql("p", "PROCEDURE", Some("dbo"), "["),
            "DROP PROCEDURE [dbo].[p]"
        );
    }

    #[test]
    fn generic_call_and_drop() {
        let sql = generic_routine_call_sql("p", "PROCEDURE", &[arg(Some("x"), false)], None, "\"");
        assert_eq!(sql, "CALL \"p\"('x');");
        let sql = generic_routine_call_sql("f", "function", &[], Some("s"), "\"");
        assert_eq!(sql, "SELECT \"s\".\"f\"() AS result;");
        assert_eq!(
            generic_drop_routine_sql("f", "FUNCTION", Some("s"), "\""),
            "DROP FUNCTION \"s\".\"f\""
        );
    }
}

#[test]
fn transaction_effect_detects_opening_statements() {
    for query in [
        "BEGIN",
        "begin;",
        "BEGIN TRANSACTION",
        "BEGIN ISOLATION LEVEL SERIALIZABLE",
        "START TRANSACTION",
        "start transaction read write",
    ] {
        assert_eq!(
            transaction_effect(query),
            TransactionEffect::Opens,
            "{query} should open a transaction"
        );
    }
}

#[test]
fn transaction_effect_detects_closing_statements() {
    for query in ["COMMIT", "commit;", "ROLLBACK", "END", "END TRANSACTION"] {
        assert_eq!(
            transaction_effect(query),
            TransactionEffect::Closes,
            "{query} should close the transaction"
        );
    }
}

#[test]
fn transaction_effect_ignores_savepoint_rollback() {
    // Unwinding to a savepoint leaves the transaction open, so the
    // connection must stay pinned.
    assert_eq!(
        transaction_effect("ROLLBACK TO SAVEPOINT before_update"),
        TransactionEffect::None
    );
    assert_eq!(
        transaction_effect("ROLLBACK TO before_update"),
        TransactionEffect::None
    );
}

#[test]
fn transaction_effect_detects_chained_and_two_phase_statements() {
    for query in [
        "COMMIT AND CHAIN",
        "commit work and chain",
        "ROLLBACK AND CHAIN",
        "ABORT AND CHAIN",
    ] {
        assert_eq!(
            transaction_effect(query),
            TransactionEffect::Chains,
            "{query}"
        );
    }
    for query in ["COMMIT AND NO CHAIN", "ABORT", "PREPARE TRANSACTION 'tx1'"] {
        assert_eq!(
            transaction_effect(query),
            TransactionEffect::Closes,
            "{query}"
        );
    }
    // Two-phase commit runs outside a transaction block and never touches the session's.
    for query in ["COMMIT PREPARED 'tx1'", "ROLLBACK PREPARED 'tx1'"] {
        assert_eq!(
            transaction_effect(query),
            TransactionEffect::None,
            "{query}"
        );
    }
}

#[test]
fn in_transaction_after_treats_a_failed_commit_as_closing() {
    use TransactionEffect::*;
    // A COMMIT failing on a deferred constraint has already ended the transaction server-side.
    assert!(!Closes.in_transaction_after(false, true));
    assert!(!Chains.in_transaction_after(false, true));
    assert!(Chains.in_transaction_after(true, true));
    assert!(Chains.in_transaction_after(true, false));
    assert!(Opens.in_transaction_after(true, false));
    // A failed BEGIN or ordinary statement leaves the state as it was.
    assert!(!Opens.in_transaction_after(false, false));
    assert!(None.in_transaction_after(false, true));
    assert!(!None.in_transaction_after(true, false));
}

#[test]
fn transaction_effect_reads_optional_noise_words_and_inner_comments() {
    for (query, effect) in [
        ("ROLLBACK WORK TO SAVEPOINT sp1", TransactionEffect::None),
        (
            "ROLLBACK TRANSACTION TO SAVEPOINT sp1",
            TransactionEffect::None,
        ),
        ("COMMIT WORK", TransactionEffect::Closes),
        (
            "COMMIT -- and chain later if needed",
            TransactionEffect::Closes,
        ),
        ("COMMIT /* and chain */", TransactionEffect::Closes),
        ("START /* explicit */ TRANSACTION", TransactionEffect::Opens),
        (
            "COMMIT /* outer /* nested */ still comment */ AND CHAIN",
            TransactionEffect::Chains,
        ),
        (
            "ROLLBACK TRANSACTION AND NO CHAIN",
            TransactionEffect::Closes,
        ),
        ("PREPARE TRANSACTION 'and chain'", TransactionEffect::Closes),
    ] {
        assert_eq!(transaction_effect(query), effect, "{query}");
    }
}

#[test]
fn transaction_effect_ignores_ordinary_statements() {
    for query in [
        "SELECT 1",
        "UPDATE t SET a = 1",
        "SAVEPOINT before_update",
        // `BEGIN` appearing as data, not as the leading keyword.
        "SELECT 'BEGIN' AS word",
        "INSERT INTO log (msg) VALUES ('COMMIT')",
    ] {
        assert_eq!(
            transaction_effect(query),
            TransactionEffect::None,
            "{query} should not change the transaction state"
        );
    }
}

#[test]
fn test_calculate_query_timing_with_rows() {
    let (server, fetch) = calculate_query_timing(50.0, Some(20.0));
    assert_eq!(server, Some(20.0));
    assert_eq!(fetch, Some(30.0));
}

#[test]
fn test_calculate_query_timing_no_rows() {
    let (server, fetch) = calculate_query_timing(50.0, None);
    assert_eq!(server, Some(50.0));
    assert_eq!(fetch, Some(0.0));
}

#[test]
fn test_calculate_query_timing_fetch_non_negative() {
    let (server, fetch) = calculate_query_timing(50.0, Some(55.0));
    assert_eq!(server, Some(55.0));
    assert_eq!(fetch, Some(0.0));
}

#[test]
fn transaction_effect_sees_through_leading_comments() {
    assert_eq!(
        transaction_effect("-- start the transaction\nBEGIN"),
        TransactionEffect::Opens
    );
    assert_eq!(
        transaction_effect("/* done */ COMMIT"),
        TransactionEffect::Closes
    );
}

#[test]
fn transaction_effect_handles_empty_input() {
    assert_eq!(transaction_effect(""), TransactionEffect::None);
    assert_eq!(transaction_effect("   \n"), TransactionEffect::None);
    assert_eq!(
        transaction_effect("-- only a comment"),
        TransactionEffect::None
    );
}

#[test]
fn transaction_effect_does_not_match_plpgsql_block_bodies() {
    // A PL/pgSQL `BEGIN ... END` arrives inside a DO or CREATE FUNCTION
    // statement, whose leading keyword is not BEGIN, so the block cannot be
    // mistaken for transaction control.
    assert_eq!(
        transaction_effect("DO $$ BEGIN RAISE NOTICE 'hi'; END $$"),
        TransactionEffect::None
    );
}

/// The marker that says the reference system of a spatial column could not
/// be read.
mod unknown_srid_marker_tests {
    use crate::drivers::common::{
        contains_unknown_srid, full_type_has_unknown_srid, full_type_without_unknown_srid,
        unknown_srid_error, SRID_UNKNOWN_MARKER, UNKNOWN_SRID_ERROR_CODE,
    };

    #[test]
    fn the_marker_is_recognized() {
        assert!(full_type_has_unknown_srid("point SRID unknown"));
        assert!(full_type_has_unknown_srid("point srid unknown"));
        assert!(!full_type_has_unknown_srid("point SRID 4326"));
        assert!(!full_type_has_unknown_srid("point"));
        // A member that says it is not the marker's own type.
        assert!(!full_type_has_unknown_srid("enum('SRID unknown','none')"));
    }

    #[test]
    fn the_marker_is_read_with_trailing_whitespace() {
        // The frontend reads the marker the same way, so both sides agree on
        // what carries it.
        assert!(full_type_has_unknown_srid("point SRID unknown "));
        assert!(full_type_has_unknown_srid("point SRID unknown\t"));
        assert_eq!(full_type_without_unknown_srid("point SRID unknown "), "point");
    }

    #[test]
    fn the_marker_is_stripped_before_a_statement() {
        assert_eq!(full_type_without_unknown_srid("point SRID unknown"), "point");
        assert_eq!(
            full_type_without_unknown_srid("point SRID unknown"),
            "point".to_string()
        );
        // A type that does not carry the marker is left alone.
        assert_eq!(
            full_type_without_unknown_srid("point SRID 4326"),
            "point SRID 4326"
        );
        assert_eq!(full_type_without_unknown_srid("varchar(255)"), "varchar(255)");
    }

    #[test]
    fn the_marker_is_not_a_declaration() {
        // The marker must never be written back as a type.
        assert!(!SRID_UNKNOWN_MARKER.chars().all(|c| c.is_ascii_digit()));
    }

    #[test]
    fn the_marker_is_found_anywhere_in_a_statement() {
        // A statement that carries the marker would write it to the database,
        // so the marker is looked for in the whole statement, not only at the
        // end of the type.
        assert!(contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `p` point SRID unknown NOT NULL"
        ));
        assert!(contains_unknown_srid("point SRID unknown"));
        assert!(contains_unknown_srid("POINT SRID UNKNOWN"));
        // A statement without the marker is left alone.
        assert!(!contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `p` point SRID 4326 NOT NULL"
        ));
        assert!(!contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `p` point NOT NULL"
        ));
    }

    #[test]
    fn a_member_that_says_the_marker_is_not_the_marker() {
        // An ENUM or a SET may hold the words in a member: the marker belongs
        // to the type in front of it, so such a type is not marked.
        assert!(!contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `e` enum('SRID unknown','none') NOT NULL"
        ));
        assert!(!contains_unknown_srid("set('SRID unknown','none')"));
        // The words alone are not a marker either.
        assert!(!contains_unknown_srid("SRID unknown"));
        assert!(!contains_unknown_srid("a SRID unknowns"));
    }

    #[test]
    fn the_words_in_a_quoted_literal_are_not_the_marker() {
        // A comment may say the words without naming a reference system, so
        // the statement is not refused for it.
        assert!(!contains_unknown_srid(
            "ALTER TABLE `t` ADD COLUMN `c` VARCHAR(20) COMMENT 'the SRID unknown marker'"
        ));
        assert!(!contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `c` VARCHAR(20) COMMENT \"the SRID unknown marker\""
        ));
        // The marker in the type of the same statement still counts.
        assert!(contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `c` point SRID unknown COMMENT 'the SRID unknown marker'"
        ));
    }

    #[test]
    fn the_words_in_a_quoted_identifier_are_not_the_marker() {
        // A table or column may be named after the words.
        assert!(!contains_unknown_srid(
            "ALTER TABLE `t SRID unknown` ADD COLUMN `c` INT"
        ));
        assert!(!contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `c SRID unknown` INT"
        ));
        // The marker in the type of the same statement still counts.
        assert!(contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `c` point SRID unknown"
        ));
    }

    #[test]
    fn a_backslash_escapes_the_quote_of_a_literal() {
        // A backslash escapes the character after it inside a literal, so the
        // literal does not end at the escaped quote: the words after it are
        // still inside the literal.
        assert!(!contains_unknown_srid(
            "CREATE TABLE `t` (`c` VARCHAR(20) COMMENT 'C:\\', `d` point SRID unknown)"
        ));
        // The marker in the type of the same statement still counts.
        assert!(contains_unknown_srid(
            "ALTER TABLE `t` MODIFY COLUMN `c` point SRID unknown COMMENT 'C:\\path'"
        ));
    }

    #[test]
    fn the_error_carries_the_code_the_frontend_translates() {
        let error = unknown_srid_error();
        assert!(error.starts_with(UNKNOWN_SRID_ERROR_CODE));
        // The code is what the frontend looks for, so it must not appear
        // anywhere else in the message.
        assert_eq!(error.matches(UNKNOWN_SRID_ERROR_CODE).count(), 1);
    }
}

#[test]
fn full_type_if_distinct_keeps_types_with_modifiers() {
    assert_eq!(
        full_type_if_distinct("varchar", Some("varchar(255)".into())),
        Some("varchar(255)".into())
    );
    assert_eq!(
        full_type_if_distinct("decimal", Some("decimal(10,2)".into())),
        Some("decimal(10,2)".into())
    );
    assert_eq!(
        full_type_if_distinct("int", Some("int unsigned".into())),
        Some("int unsigned".into())
    );
    assert_eq!(
        full_type_if_distinct("ARRAY", Some("integer[]".into())),
        Some("integer[]".into())
    );
}

#[test]
fn full_type_if_distinct_drops_repeats_and_blanks() {
    assert_eq!(full_type_if_distinct("text", Some("text".into())), None);
    assert_eq!(full_type_if_distinct("TEXT", Some("text".into())), None);
    assert_eq!(
        full_type_if_distinct("integer", Some(" integer ".into())),
        None
    );
    assert_eq!(full_type_if_distinct("int", Some(String::new())), None);
    assert_eq!(full_type_if_distinct("int", Some("   ".into())), None);
    assert_eq!(full_type_if_distinct("int", None), None);
}

#[test]
fn full_type_if_distinct_trims_the_kept_value() {
    assert_eq!(
        full_type_if_distinct("char", Some(" char(10) ".into())),
        Some("char(10)".into())
    );
}

#[test]
fn check_explainable_statement_accepts_one_explainable_statement() {
    for dialect in [SqlDialect::Sqlite, SqlDialect::Mysql, SqlDialect::Postgres] {
        for query in [
            "SELECT * FROM users",
            "SELECT 1;",
            "DELETE FROM users WHERE id = 1;  ",
            "-- note\nUPDATE users SET name = 'a;b'",
            "SELECT ';' AS semi",
        ] {
            assert!(
                check_explainable_statement_for_dialect(query, dialect, false).is_ok(),
                "{dialect:?} {query:?}"
            );
        }
    }
    assert!(
        check_explainable_statement_for_dialect("# note\nSELECT 1", SqlDialect::Mysql, true)
            .is_ok()
    );
}

#[test]
fn check_explainable_statement_refuses_a_second_statement() {
    for (dialect, query) in [
        (SqlDialect::Sqlite, "SELECT 1; DELETE FROM users"),
        (SqlDialect::Sqlite, "SELECT 1;DELETE FROM users;"),
        (SqlDialect::Mysql, "SELECT 1 # '\n; DROP TABLE users"),
        (SqlDialect::Mysql, "SELECT 'a\\'; DROP TABLE users; -- '"),
        (
            SqlDialect::Postgres,
            "SELECT 1; SELECT pg_terminate_backend(1)",
        ),
    ] {
        let error = check_explainable_statement_for_dialect(query, dialect, true).unwrap_err();
        assert!(
            error.contains("single statement"),
            "{dialect:?} {query:?}: {error}"
        );
    }
}

#[test]
fn check_explainable_statement_refuses_executing_prefixes() {
    for query in [
        "ANALYZE DELETE FROM users",
        "ANALYZE SELECT 1",
        "EXPLAIN ANALYZE DELETE FROM users",
        "CREATE TABLE t (id INT)",
        "",
    ] {
        assert!(
            check_explainable_statement_for_dialect(query, SqlDialect::Mysql, true).is_err(),
            "{query:?}"
        );
    }
}

#[test]
fn check_explainable_statement_uses_the_driver_capabilities() {
    let mysql = DriverCapabilities {
        sql_dialect: Some(SqlDialect::Mysql),
        ..Default::default()
    };
    assert!(check_explainable_statement("SELECT 1", &mysql).is_ok());
    assert!(check_explainable_statement("SELECT 1 # '\n; DELETE FROM t", &mysql).is_err());
    // No dialect: every lexer profile, so the strictest reading wins.
    let unknown = DriverCapabilities::default();
    assert!(check_explainable_statement("SELECT 1; DELETE FROM t", &unknown).is_err());
}

fn count_body(query: &str) -> String {
    let count = build_count_query(query);
    let body = count
        .strip_prefix("SELECT COUNT(*) FROM (")
        .and_then(|rest| rest.strip_suffix("\n) as count_wrapper"))
        .expect("count wrapper");
    body.to_string()
}

#[test]
fn build_count_query_keeps_the_closing_paren_out_of_a_trailing_comment() {
    // A trailing comment stays, but the `)` is on the next line.
    for query in [
        "SELECT * FROM orders -- recent first",
        "SELECT * FROM orders # recent",
        "SELECT * FROM orders -- note (a)",
        "SELECT * FROM orders --note",
        "SELECT * FROM orders /* newest ) */",
        "WITH recent AS (\n  SELECT * FROM orders -- last week\n)\nSELECT * FROM recent",
    ] {
        assert_eq!(count_body(query), query, "{query:?}");
    }
}

#[test]
fn build_count_query_drops_the_trailing_terminator() {
    assert_eq!(count_body("SELECT 1;"), "SELECT 1");
    assert_eq!(count_body("  SELECT 1;;\n"), "SELECT 1");
    assert_eq!(count_body("SELECT 1 ;"), "SELECT 1 ");
}

#[test]
fn build_count_query_leaves_quoted_and_nested_text_alone() {
    // Each one counted before the `)` moved, so only the newline may change.
    for query in [
        "SELECT $$a; -- b$$ AS s",
        "SELECT * FROM t /* a /* b */ ; -- */",
        "SELECT 'x\\', '; -- ' AS y FROM t",
    ] {
        assert_eq!(
            build_count_query(query),
            format!("SELECT COUNT(*) FROM ({query}\n) as count_wrapper"),
            "{query:?}"
        );
    }
}
