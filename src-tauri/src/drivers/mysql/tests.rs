use super::build_mysql_pk_where;
use super::helpers::{
    inline_str_placeholders, mysql_bytes_literal, mysql_column_types, mysql_spatial_column_type,
    mysql_spatial_srid_type, mysql_spatial_srs_ids, mysql_spatial_srs_lookup, mysql_string_literal,
    mysql_supports_srs_lookup, qualified_name, SpatialSrsLookup,
};
use super::{is_text_protocol_stmt, push_mysql_update_value, MysqlDriver, TextProto};
use crate::drivers::driver_trait::DatabaseDriver;
use crate::models::{ConnectionParams, DatabaseSelection};

#[test]
fn qualified_name_prefixes_the_database() {
    assert_eq!(qualified_name(Some("db_b"), "v_test"), "`db_b`.`v_test`");
}

#[test]
fn qualified_name_without_database_stays_unqualified() {
    assert_eq!(qualified_name(None, "v_test"), "`v_test`");
    assert_eq!(qualified_name(Some(""), "v_test"), "`v_test`");
}

#[test]
fn qualified_name_escapes_backticks_and_keeps_other_characters() {
    assert_eq!(
        qualified_name(Some("weird`db"), "weird`view"),
        "`weird``db`.`weird``view`"
    );
    assert_eq!(qualified_name(Some("my.db"), "vüé 1"), "`my.db`.`vüé 1`");
}

#[test]
fn build_connection_url_includes_disabled_ssl_mode() {
    let driver = MysqlDriver::new();
    let params = ConnectionParams {
        driver: "mysql".to_string(),
        host: Some("127.0.0.1".to_string()),
        port: Some(3306),
        username: Some("root".to_string()),
        password: Some("secret".to_string()),
        database: DatabaseSelection::Single("dec".to_string()),
        ssl_mode: Some("disabled".to_string()),
        ssl_ca: None,
        ssl_cert: None,
        ssl_key: None,
        ssh_enabled: None,
        ssh_connection_id: None,
        ssh_host: None,
        ssh_port: None,
        ssh_user: None,
        ssh_password: None,
        ssh_key_file: None,
        ssh_key_passphrase: None,
        save_in_keychain: None,
        connection_id: None,
        ..Default::default()
    };

    let url = driver.build_connection_url(&params).unwrap();

    assert!(url.contains("ssl-mode=disabled"), "url was: {url}");
}

// -- Text-protocol literal helpers (Warpgate / cleartext bastion path) -----

#[test]
fn mysql_string_literal_quotes_and_escapes() {
    // Default sql_mode: backslash escapes enabled.
    assert_eq!(mysql_string_literal("public", false), "'public'");
    assert_eq!(mysql_string_literal("o'brien", false), "'o\\'brien'");
    assert_eq!(mysql_string_literal("a\\b", false), "'a\\\\b'");
    assert_eq!(mysql_string_literal("line\nbreak", false), "'line\\nbreak'");
    assert_eq!(mysql_string_literal("", false), "''");
}

#[test]
fn mysql_string_literal_no_backslash_escapes_mode() {
    // Under NO_BACKSLASH_ESCAPES the backslash is literal, so quotes are
    // doubled and backslashes are left untouched. Escaping a single quote as
    // `\'` (the default-mode form) would be mis-parsed here and is an
    // injection vector — verify we use `''` instead.
    assert_eq!(mysql_string_literal("public", true), "'public'");
    assert_eq!(mysql_string_literal("o'brien", true), "'o''brien'");
    assert_eq!(mysql_string_literal("a\\b", true), "'a\\b'");
    // A trailing backslash must not escape the closing quote.
    assert_eq!(mysql_string_literal("ends\\", true), "'ends\\'");
    assert_eq!(
        mysql_string_literal("' OR '1'='1", true),
        "''' OR ''1''=''1'"
    );
}

#[test]
fn mysql_bytes_literal_hex_encodes() {
    assert_eq!(mysql_bytes_literal(&[]), "x''");
    assert_eq!(mysql_bytes_literal(&[0x00, 0x0f, 0xff]), "x'000fff'");
    assert_eq!(mysql_bytes_literal(b"AB"), "x'4142'");
}

#[test]
fn mysql_json_update_value_binds_without_json_cast() {
    let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("SET `payload` = ");

    push_mysql_update_value(
        &mut qb,
        &serde_json::json!({ "ok": true }),
        TextProto::PREPARED,
        1024,
    )
    .unwrap();

    assert_eq!(qb.sql(), "SET `payload` = ?");
}

#[test]
fn mysql_json_update_value_inlines_without_json_cast_in_text_protocol() {
    let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("SET `payload` = ");

    push_mysql_update_value(
        &mut qb,
        &serde_json::json!({ "ok": true }),
        TextProto::protocol_only(true),
        1024,
    )
    .unwrap();

    assert_eq!(qb.sql(), "SET `payload` = '{\\\"ok\\\":true}'");
}

#[test]
fn inline_str_placeholders_substitutes_in_order() {
    let sql = "WHERE table_schema = ? AND table_name = ?";
    assert_eq!(
        inline_str_placeholders(sql, &["mydb", "users"], false),
        "WHERE table_schema = 'mydb' AND table_name = 'users'"
    );
}

#[test]
fn inline_str_placeholders_escapes_injection_attempt() {
    let sql = "WHERE table_schema = ?";
    assert_eq!(
        inline_str_placeholders(sql, &["x' OR '1'='1"], false),
        "WHERE table_schema = 'x\\' OR \\'1\\'=\\'1'"
    );
    // Same payload under NO_BACKSLASH_ESCAPES: quotes are doubled.
    assert_eq!(
        inline_str_placeholders(sql, &["x' OR '1'='1"], true),
        "WHERE table_schema = 'x'' OR ''1''=''1'"
    );
}

#[test]
fn inline_str_placeholders_leaves_extra_placeholders() {
    // Fewer binds than placeholders: the surplus `?` stays untouched.
    assert_eq!(
        inline_str_placeholders("a = ? AND b = ?", &["1"], false),
        "a = '1' AND b = ?"
    );
    assert_eq!(
        inline_str_placeholders("no params here", &[], false),
        "no params here"
    );
}

#[test]
fn routes_mysql_routine_ddl_through_text_protocol() {
    for sql in [
        "DROP PROCEDURE IF EXISTS sociedades_close;",
        "CREATE PROCEDURE sociedades_close() SELECT 1;",
        "CREATE DEFINER=`root`@`localhost` PROCEDURE sociedades_close() SELECT 1;",
        "CREATE  DEFINER=`root`@`localhost` PROCEDURE sociedades_close() SELECT 1;",
        "CREATE DEFINER=`root`@`localhost`   PROCEDURE sociedades_close() SELECT 1;",
        "CREATE OR REPLACE PROCEDURE sociedades_close() SELECT 1;",
        "CREATE OR  REPLACE PROCEDURE sociedades_close() SELECT 1;",
        "CREATE OR  REPLACE DEFINER=`root`@`localhost` PROCEDURE sociedades_close() SELECT 1;",
        "CREATE OR REPLACE  DEFINER=`root`@`localhost` PROCEDURE sociedades_close() SELECT 1;",
        "CREATE OR REPLACE DEFINER=`root`@`localhost` PROCEDURE sociedades_close() SELECT 1;",
        "CREATE OR REPLACE DEFINER=`root`@`localhost`   PROCEDURE sociedades_close() SELECT 1;",
        "ALTER PROCEDURE sociedades_close COMMENT 'patched';",
        "DROP FUNCTION IF EXISTS sociedades_total;",
        "CREATE FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE DEFINER=`root`@`localhost` FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE  DEFINER=`root`@`localhost` FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE DEFINER=`root`@`localhost`   FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE OR REPLACE FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE OR  REPLACE FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE OR  REPLACE DEFINER=`root`@`localhost` FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE OR REPLACE  DEFINER=`root`@`localhost` FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE OR REPLACE DEFINER=`root`@`localhost` FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE OR REPLACE DEFINER=`root`@`localhost`   FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "ALTER FUNCTION sociedades_total COMMENT 'patched';",
    ] {
        assert!(
            is_text_protocol_stmt(sql),
            "expected text protocol routing for {sql}"
        );
    }
}

#[test]
fn keeps_regular_dml_out_of_text_protocol_classifier() {
    for sql in [
        "SELECT * FROM routines",
        "INSERT INTO routines(name) VALUES ('sociedades_close')",
        "DROP TABLE IF EXISTS routines_backup",
        // `CREATE OR REPLACE` is also valid for non-routine objects such as
        // VIEW that are not part of this routing rule — must not match.
        "CREATE OR REPLACE VIEW routines_view AS SELECT 1",
    ] {
        assert!(
            !is_text_protocol_stmt(sql),
            "did not expect text protocol routing for {sql}"
        );
    }
}

#[test]
fn definer_view_with_routine_words_in_body_is_not_text_protocol() {
    // `CREATE [OR REPLACE] DEFINER … VIEW … AS SELECT …` must not be
    // classified as a routine even when the SELECT body mentions
    // `PROCEDURE`/`FUNCTION`. Regression for the loose `contains`-based
    // matching that searched the full statement.
    for sql in [
        "CREATE DEFINER=`root`@`localhost` VIEW v AS SELECT 'call PROCEDURE foo' AS col",
        "CREATE OR REPLACE DEFINER=`root`@`localhost` VIEW v AS SELECT name FROM routines WHERE note LIKE '%FUNCTION%'",
        "CREATE OR REPLACE DEFINER=CURRENT_USER() VIEW v AS SELECT 'PROCEDURE' AS word UNION SELECT 'FUNCTION' AS word",
    ] {
        assert!(
            !is_text_protocol_stmt(sql),
            "DEFINER … VIEW with routine words in body must not route through text protocol: {sql}"
        );
    }
}

#[test]
fn spaced_definer_routes_routines_through_text_protocol() {
    // MySQL accepts spaced definer forms such as `'root' @ 'localhost'`
    // where the value contains internal whitespace. The classifier must
    // skip past the whole definer value and find the real object keyword
    // instead of stopping at the first space inside the definer.
    for sql in [
        "CREATE DEFINER = 'root' @ 'localhost' PROCEDURE sociedades_close() SELECT 1;",
        "CREATE DEFINER = 'root' @ 'localhost'   PROCEDURE sociedades_close() SELECT 1;",
        "CREATE OR REPLACE DEFINER = 'root' @ 'localhost' FUNCTION sociedades_total() RETURNS INT RETURN 1;",
        "CREATE OR REPLACE DEFINER = 'root' @ 'localhost'   FUNCTION sociedades_total() RETURNS INT RETURN 1;",
    ] {
        assert!(
            is_text_protocol_stmt(sql),
            "expected text protocol routing for spaced definer routine: {sql}"
        );
    }
}

#[test]
fn spaced_definer_view_with_routine_words_in_body_is_not_text_protocol() {
    // A spaced definer must not let `PROCEDURE`/`FUNCTION` words that
    // appear inside a VIEW body route the statement through text
    // protocol — only the actual object-type keyword after the definer
    // clause counts, and the scan must stop at `VIEW` before reaching
    // the body.
    for sql in [
        "CREATE DEFINER = 'root' @ 'localhost' VIEW v AS SELECT 'call PROCEDURE foo' AS col",
        "CREATE OR REPLACE DEFINER = 'root' @ 'localhost' VIEW v AS SELECT name FROM routines WHERE note LIKE '%FUNCTION%'",
        "CREATE DEFINER = 'root' @ 'localhost' VIEW v AS SELECT 'PROCEDURE' AS word UNION SELECT 'FUNCTION' AS word",
    ] {
        assert!(
            !is_text_protocol_stmt(sql),
            "spaced definer VIEW with routine words in body must not route through text protocol: {sql}"
        );
    }
}

#[test]
fn routes_mysql_trigger_and_event_ddl_through_text_protocol() {
    for sql in [
        "CREATE TRIGGER t_ins AFTER INSERT ON a FOR EACH ROW SET @x = 1;",
        "CREATE  TRIGGER t_ins AFTER INSERT ON a FOR EACH ROW SET @x = 1;",
        "create trigger t_ins after insert on a for each row set @x = 1;",
        "DROP TRIGGER IF EXISTS t_ins;",
        "DROP   TRIGGER t_ins;",
        "CREATE EVENT e_purge ON SCHEDULE EVERY 1 DAY DO DELETE FROM logs;",
        "CREATE  EVENT e_purge ON SCHEDULE EVERY 1 DAY DO DELETE FROM logs;",
        "ALTER EVENT e_purge DISABLE;",
        "ALTER  EVENT e_purge DISABLE;",
        "DROP EVENT IF EXISTS e_purge;",
        "DROP  EVENT e_purge;",
        "CREATE OR REPLACE TRIGGER t_ins AFTER INSERT ON a FOR EACH ROW SET @x = 1;",
        "CREATE OR  REPLACE EVENT e_purge ON SCHEDULE EVERY 1 DAY DO DELETE FROM logs;",
        "CREATE DEFINER=`root`@`localhost` TRIGGER t_ins AFTER INSERT ON a FOR EACH ROW SET @x = 1;",
        "CREATE  DEFINER=`root`@`localhost`   TRIGGER t_ins AFTER INSERT ON a FOR EACH ROW SET @x = 1;",
        "CREATE DEFINER = 'root' @ 'localhost' TRIGGER t_ins AFTER INSERT ON a FOR EACH ROW SET @x = 1;",
        "CREATE OR REPLACE DEFINER=`root`@`localhost` TRIGGER t_ins AFTER INSERT ON a FOR EACH ROW SET @x = 1;",
        "CREATE DEFINER=`root`@`localhost` EVENT e_purge ON SCHEDULE EVERY 1 DAY DO DELETE FROM logs;",
        "CREATE DEFINER = 'root' @ 'localhost' EVENT e_purge ON SCHEDULE EVERY 1 DAY DO DELETE FROM logs;",
        "CREATE OR  REPLACE DEFINER = 'root' @ 'localhost' EVENT e_purge ON SCHEDULE EVERY 1 DAY DO DELETE FROM logs;",
        "ALTER DEFINER=`root`@`localhost` EVENT e_purge DISABLE;",
        "ALTER  DEFINER = 'root' @ 'localhost' EVENT e_purge DISABLE;",
        // The inner `;` is what kept these off the single-statement text path.
        "CREATE TRIGGER t_ins AFTER INSERT ON a\nFOR EACH ROW\nBEGIN\n    INSERT INTO log(id) VALUES (NEW.id);\n    SET @x = 1;\nEND",
        "CREATE DEFINER=`root`@`localhost` EVENT e_purge\nON SCHEDULE EVERY 1 DAY\nDO\nBEGIN\n    DELETE FROM logs;\n    SET @x = 1;\nEND",
        "-- audit inserts\nCREATE TRIGGER t_ins AFTER INSERT ON a\nFOR EACH ROW\nBEGIN\n    INSERT INTO log(id) VALUES (NEW.id);\nEND",
    ] {
        assert!(
            is_text_protocol_stmt(sql),
            "expected text protocol routing for {sql}"
        );
    }
}

#[test]
fn keeps_trigger_and_event_lookalikes_out_of_text_protocol_classifier() {
    for sql in [
        "SELECT * FROM triggers_log",
        "INSERT INTO event_log(name) VALUES ('CREATE TRIGGER')",
        "SHOW TRIGGERS",
        "SHOW EVENTS",
        "DROP TABLE IF EXISTS event",
        "CREATE DEFINER=`root`@`localhost` VIEW v AS SELECT 'call TRIGGER foo' AS col",
        "CREATE OR REPLACE DEFINER = 'root' @ 'localhost' VIEW v AS SELECT event AS EVENT FROM logs",
        "CREATE DEFINER=`root`@`localhost` VIEW v AS SELECT 1 AS TRIGGER ",
        "ALTER DEFINER=`root`@`localhost` VIEW v AS SELECT 1 AS EVENT ",
    ] {
        assert!(
            !is_text_protocol_stmt(sql),
            "did not expect text protocol routing for {sql}"
        );
    }
}

mod script_sql_mode_tests {
    use super::super::helpers::mysql_script_sql_mode;

    #[test]
    fn takes_out_the_modes_the_app_added() {
        assert_eq!(
            mysql_script_sql_mode(
                "STRICT_TRANS_TABLES,PIPES_AS_CONCAT,IGNORE_SPACE,NO_ENGINE_SUBSTITUTION",
                "STRICT_TRANS_TABLES"
            )
            .as_deref(),
            Some("STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION")
        );
        assert_eq!(
            mysql_script_sql_mode("PIPES_AS_CONCAT,IGNORE_SPACE", "").as_deref(),
            Some("")
        );
    }

    #[test]
    fn keeps_the_modes_the_server_sets() {
        assert_eq!(
            mysql_script_sql_mode("PIPES_AS_CONCAT,IGNORE_SPACE", "PIPES_AS_CONCAT").as_deref(),
            Some("PIPES_AS_CONCAT")
        );
        let ansi = "REAL_AS_FLOAT,PIPES_AS_CONCAT,ANSI_QUOTES,IGNORE_SPACE,ANSI";
        assert_eq!(mysql_script_sql_mode(ansi, ansi), None);
    }

    #[test]
    fn leaves_a_session_without_them_alone() {
        assert_eq!(mysql_script_sql_mode("ANSI_QUOTES", ""), None);
        assert_eq!(mysql_script_sql_mode("", ""), None);
    }
}

mod dump_sql_mode_tests {
    use super::super::helpers::mysql_dump_sql_mode;

    #[test]
    fn takes_out_the_modes_that_refuse_zero_dates() {
        assert_eq!(
            mysql_dump_sql_mode("STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ANSI_QUOTES")
                .as_deref(),
            Some("STRICT_TRANS_TABLES,ANSI_QUOTES")
        );
        assert_eq!(
            mysql_dump_sql_mode(
                "STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,\
                 ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION"
            )
            .as_deref(),
            Some(
                "STRICT_TRANS_TABLES,STRICT_ALL_TABLES,ERROR_FOR_DIVISION_BY_ZERO,\
                 NO_ENGINE_SUBSTITUTION"
            )
        );
    }

    #[test]
    fn leaves_a_mode_that_accepts_them_alone() {
        assert_eq!(mysql_dump_sql_mode("STRICT_TRANS_TABLES"), None);
        assert_eq!(mysql_dump_sql_mode(""), None);
    }
}

mod column_default_sql_tests {
    use super::super::helpers::{
        mysql_default_sql, mysql_is_generated, mysql_is_invisible, mysql_on_update, mysql_reports_hex_binary_defaults,
        mysql_server_flags, sql_mode_has_no_backslash_escapes,
    };

    fn mysql(raw: Option<&str>, extra: &str, data_type: &str) -> Option<String> {
        mysql_default_sql(raw, extra, data_type, false, false, false)
    }

    #[test]
    fn quotes_mysql_literals_like_show_create_table() {
        assert_eq!(mysql(Some("new"), "", "varchar").as_deref(), Some("'new'"));
        assert_eq!(mysql(Some("5"), "", "int").as_deref(), Some("'5'"));
        assert_eq!(
            mysql(Some("1.50"), "", "decimal").as_deref(),
            Some("'1.50'")
        );
        assert_eq!(
            mysql(Some("2020-01-02"), "", "date").as_deref(),
            Some("'2020-01-02'")
        );
        assert_eq!(mysql(Some("y"), "", "enum").as_deref(), Some("'y'"));
        assert_eq!(mysql(Some(""), "", "varchar").as_deref(), Some("''"));
    }

    #[test]
    fn escapes_quotes_and_backslashes_for_the_sql_mode() {
        assert_eq!(
            mysql(Some("it's \\ x"), "", "varchar").as_deref(),
            Some("'it\\'s \\\\ x'")
        );
        assert_eq!(
            mysql_default_sql(Some("it's \\ x"), "", "varchar", false, true, false).as_deref(),
            Some("'it''s \\ x'")
        );
    }

    #[test]
    fn a_string_that_reads_current_timestamp_stays_a_string() {
        assert_eq!(
            mysql(Some("CURRENT_TIMESTAMP"), "", "varchar").as_deref(),
            Some("'CURRENT_TIMESTAMP'")
        );
    }

    #[test]
    fn keeps_expression_defaults_as_expressions() {
        assert_eq!(
            mysql(Some("CURRENT_TIMESTAMP"), "DEFAULT_GENERATED", "timestamp").as_deref(),
            Some("CURRENT_TIMESTAMP")
        );
        assert_eq!(
            mysql(
                Some("CURRENT_TIMESTAMP(3)"),
                "DEFAULT_GENERATED",
                "datetime"
            )
            .as_deref(),
            Some("CURRENT_TIMESTAMP(3)")
        );
        assert_eq!(
            mysql(Some("uuid()"), "DEFAULT_GENERATED", "varchar").as_deref(),
            Some("(uuid())")
        );
        assert_eq!(
            mysql(Some("json_array()"), "DEFAULT_GENERATED", "json").as_deref(),
            Some("(json_array())")
        );
    }

    #[test]
    fn unescapes_expression_defaults_with_string_literals() {
        // COLUMN_DEFAULT escapes quotes and backslashes once more than
        // SHOW CREATE TABLE prints them (bytes checked with HEX() on 8.4).
        assert_eq!(
            mysql(
                Some(r"concat(_latin1\'a\',_latin1\'b\')"),
                "DEFAULT_GENERATED",
                "varchar"
            )
            .as_deref(),
            Some("(concat(_latin1'a',_latin1'b'))")
        );
        assert_eq!(
            mysql(
                Some(r"json_object(_latin1\'a\',_latin1\'it\\\'s\')"),
                "DEFAULT_GENERATED",
                "json"
            )
            .as_deref(),
            Some(r"(json_object(_latin1'a',_latin1'it\'s'))")
        );
        assert_eq!(
            mysql(
                Some(r"json_array(_latin1\'x\\\\y\')"),
                "DEFAULT_GENERATED",
                "json"
            )
            .as_deref(),
            Some(r"(json_array(_latin1'x\\y'))")
        );
    }

    #[test]
    fn expression_literals_follow_no_backslash_escapes() {
        let nbe = |raw: &str| {
            mysql_default_sql(Some(raw), "DEFAULT_GENERATED", "json", false, true, false)
        };
        assert_eq!(
            nbe(r"concat(_latin1\'a\',_latin1\'b\')").as_deref(),
            Some("(concat(_latin1'a',_latin1'b'))")
        );
        assert_eq!(
            nbe(r"json_object(_latin1\'a\',_latin1\'it\\\'s\')").as_deref(),
            Some("(json_object(_latin1'a',_latin1'it''s'))")
        );
        assert_eq!(
            nbe(r"json_array(_latin1\'x\\\\y\')").as_deref(),
            Some(r"(json_array(_latin1'x\y'))")
        );
        assert_eq!(
            nbe(r"concat(_utf8mb4\'a\\nb\',`col`)").as_deref(),
            Some("(concat(_utf8mb4'a\nb',`col`))")
        );
    }

    #[test]
    fn mysql_57_current_timestamp_has_no_marker_but_stays_bare() {
        assert_eq!(
            mysql(
                Some("CURRENT_TIMESTAMP"),
                "on update CURRENT_TIMESTAMP",
                "timestamp"
            )
            .as_deref(),
            Some("CURRENT_TIMESTAMP")
        );
    }

    #[test]
    fn keeps_bit_literals() {
        assert_eq!(mysql(Some("b'1'"), "", "bit").as_deref(), Some("b'1'"));
    }

    #[test]
    fn no_default_stays_none() {
        assert_eq!(mysql(None, "", "varchar"), None);
    }

    #[test]
    fn mariadb_defaults_are_already_sql() {
        let maria = |raw| mysql_default_sql(Some(raw), "", "varchar", true, false, false);
        assert_eq!(maria("'new'").as_deref(), Some("'new'"));
        assert_eq!(
            maria("current_timestamp()").as_deref(),
            Some("current_timestamp()")
        );
        assert_eq!(maria("5").as_deref(), Some("5"));
        assert_eq!(maria("NULL"), None);
    }

    #[test]
    fn reads_on_update_from_extra() {
        assert_eq!(
            mysql_on_update("DEFAULT_GENERATED on update CURRENT_TIMESTAMP").as_deref(),
            Some("CURRENT_TIMESTAMP")
        );
        assert_eq!(
            mysql_on_update("on update current_timestamp(3)").as_deref(),
            Some("current_timestamp(3)")
        );
        assert_eq!(mysql_on_update("auto_increment"), None);
        assert_eq!(mysql_on_update(""), None);
    }

    #[test]
    fn reads_invisible_from_extra() {
        assert!(mysql_is_invisible("INVISIBLE"));
        assert!(mysql_is_invisible("DEFAULT_GENERATED INVISIBLE"));
        assert!(mysql_is_invisible("invisible"));
        assert!(!mysql_is_invisible("auto_increment"));
        assert!(!mysql_is_invisible(""));
    }

    #[test]
    fn reads_generated_from_extra() {
        assert!(mysql_is_generated("VIRTUAL GENERATED"));
        assert!(mysql_is_generated("STORED GENERATED"));
        assert!(mysql_is_generated("VIRTUAL"));
        assert!(mysql_is_generated("PERSISTENT"));
        assert!(mysql_is_generated("virtual generated"));
        assert!(!mysql_is_generated("DEFAULT_GENERATED"));
        assert!(!mysql_is_generated("DEFAULT_GENERATED INVISIBLE"));
        assert!(!mysql_is_generated("auto_increment"));
        assert!(!mysql_is_generated(""));
    }

    #[test]
    fn keeps_mysql_8_binary_hex_defaults_as_hex_literals() {
        let hex = |raw, data_type| mysql_default_sql(Some(raw), "", data_type, false, false, true);
        assert_eq!(hex("0x6162", "varbinary").as_deref(), Some("0x6162"));
        assert_eq!(hex("0x6162", "BINARY").as_deref(), Some("0x6162"));
        // An empty binary default is reported as a bare `0x`, which is no SQL.
        assert_eq!(hex("0x", "varbinary").as_deref(), Some("''"));
        assert_eq!(hex("", "varbinary").as_deref(), Some("''"));
        assert_eq!(hex("0x6162", "varchar").as_deref(), Some("'0x6162'"));
    }

    #[test]
    fn mysql_5_7_binary_defaults_are_raw_bytes() {
        // 5.7 reports `DEFAULT '0x61'` as `0x61`: it is a string, not hex.
        let raw = |raw| mysql_default_sql(Some(raw), "", "varbinary", false, false, false);
        assert_eq!(raw("0x61").as_deref(), Some("'0x61'"));
        assert_eq!(raw("ab").as_deref(), Some("'ab'"));
    }

    #[test]
    fn reads_which_servers_report_hex_binary_defaults() {
        assert!(mysql_reports_hex_binary_defaults("8.0.46-0ubuntu0.24.04.6"));
        assert!(mysql_reports_hex_binary_defaults("8.4.6"));
        assert!(mysql_reports_hex_binary_defaults("9.1.0"));
        assert!(!mysql_reports_hex_binary_defaults("5.7.44"));
        assert!(!mysql_reports_hex_binary_defaults(
            "10.11.8-MariaDB-ubu2204"
        ));
        assert!(!mysql_reports_hex_binary_defaults(""));
    }

    #[test]
    fn reads_server_flags() {
        assert_eq!(
            mysql_server_flags("8.4.6", "STRICT_TRANS_TABLES"),
            (false, false)
        );
        assert_eq!(
            mysql_server_flags(
                "10.11.8-MariaDB-ubu2204",
                "NO_BACKSLASH_ESCAPES,ANSI_QUOTES"
            ),
            (true, true)
        );
    }

    #[test]
    fn sql_mode_has_no_backslash_escapes_matches_exact_token_only() {
        assert!(!sql_mode_has_no_backslash_escapes(""));
        assert!(!sql_mode_has_no_backslash_escapes(
            "NO_BACKSLASH_ESCAPES_SUFFIX"
        ));
        assert!(!sql_mode_has_no_backslash_escapes(
            "STRICT_TRANS_TABLES,PREFIX_NO_BACKSLASH_ESCAPES"
        ));
        assert!(sql_mode_has_no_backslash_escapes("no_backslash_escapes"));
        assert!(sql_mode_has_no_backslash_escapes(
            "  No_Backslash_Escapes  "
        ));
        assert!(sql_mode_has_no_backslash_escapes(
            "ONLY_FULL_GROUP_BY, NO_BACKSLASH_ESCAPES ,STRICT_ALL_TABLES"
        ));
    }
}

mod alter_column_keeps_default_tests {
    use super::*;
    use crate::models::ColumnDefinition;

    fn column(name: &str, default: Option<&str>, on_update: Option<&str>) -> ColumnDefinition {
        ColumnDefinition {
            name: name.into(),
            data_type: "TIMESTAMP".into(),
            is_nullable: false,
            is_pk: false,
            is_auto_increment: false,
            default_value: default.map(Into::into),
            comment: None,
            on_update: on_update.map(Into::into),
        }
    }

    #[tokio::test]
    async fn rename_restates_default_and_on_update() {
        let old = column(
            "updated",
            Some("CURRENT_TIMESTAMP"),
            Some("CURRENT_TIMESTAMP"),
        );
        let new = column(
            "modified_at",
            Some("CURRENT_TIMESTAMP"),
            Some("CURRENT_TIMESTAMP"),
        );
        let sql = MysqlDriver::new()
            .get_alter_column_sql("t", old, new, None)
            .await
            .unwrap();
        assert_eq!(
            sql,
            vec![
                "ALTER TABLE `t` CHANGE `updated` `modified_at` TIMESTAMP NOT NULL \
                 DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP"
                    .to_string()
            ]
        );
    }

    #[tokio::test]
    async fn no_on_update_without_one() {
        let sql = MysqlDriver::new()
            .get_alter_column_sql("t", column("a", None, None), column("b", None, None), None)
            .await
            .unwrap();
        assert_eq!(
            sql,
            vec!["ALTER TABLE `t` CHANGE `a` `b` TIMESTAMP NOT NULL".to_string()]
        );
    }
}

mod mysql_column_types_tests {
    use super::*;

    fn types(data_type: &str, column_type: &str) -> (String, Option<String>) {
        mysql_column_types(data_type.to_string(), column_type.to_string())
    }

    #[test]
    fn keeps_the_base_name_and_moves_the_column_type_to_full_type() {
        assert_eq!(
            types("varchar", "varchar(255)"),
            ("varchar".to_string(), Some("varchar(255)".to_string()))
        );
        assert_eq!(
            types("decimal", "decimal(10,2)"),
            ("decimal".to_string(), Some("decimal(10,2)".to_string()))
        );
        assert_eq!(
            types("tinyint", "tinyint(1)"),
            ("tinyint".to_string(), Some("tinyint(1)".to_string()))
        );
        assert_eq!(
            types("int", "int unsigned"),
            ("int".to_string(), Some("int unsigned".to_string()))
        );
        assert_eq!(
            types("int", "int(11)"),
            ("int".to_string(), Some("int(11)".to_string()))
        );
        assert_eq!(
            types("datetime", "datetime(3)"),
            ("datetime".to_string(), Some("datetime(3)".to_string()))
        );
    }

    #[test]
    fn omits_full_type_when_the_column_type_adds_nothing() {
        assert_eq!(types("text", "text"), ("text".to_string(), None));
        assert_eq!(types("json", "json"), ("json".to_string(), None));
        assert_eq!(types("int", ""), ("int".to_string(), None));
    }

    #[test]
    fn enum_and_set_keep_their_values_in_data_type() {
        assert_eq!(
            types("enum", "enum('pending','approved')"),
            ("enum('pending','approved')".to_string(), None)
        );
        assert_eq!(
            types("SET", "set('a','b')"),
            ("set('a','b')".to_string(), None)
        );
    }
}

mod build_mysql_pk_where_tests {
    use super::*;
    use std::collections::HashMap;

    #[test]
    fn single_column_returns_correct_pair() {
        let mut pk_map = HashMap::new();
        pk_map.insert("id".to_string(), serde_json::json!(42));
        let pairs = build_mysql_pk_where(&pk_map, &Default::default()).unwrap();
        assert_eq!(pairs.len(), 1);
        assert_eq!(pairs[0].0, "id");
        assert_eq!(pairs[0].1, serde_json::json!(42));
    }

    #[test]
    fn composite_pk_columns_are_sorted_alphabetically() {
        let mut pk_map = HashMap::new();
        pk_map.insert("z_col".to_string(), serde_json::json!(1));
        pk_map.insert("a_col".to_string(), serde_json::json!(2));
        let pairs = build_mysql_pk_where(&pk_map, &Default::default()).unwrap();
        assert_eq!(pairs[0].0, "a_col");
        assert_eq!(pairs[1].0, "z_col");
    }

    #[test]
    fn float_identities_widen_without_changing_other_column_values() {
        let float_columns = std::collections::HashSet::from(["price".to_string()]);
        for (shown, widened) in [
            (89.9, 89.9000015258789),
            (59.99, 59.9900016784668),
            (29.5, 29.5),
        ] {
            let pk_map = HashMap::from([
                ("price".to_string(), serde_json::json!(shown)),
                ("double_price".to_string(), serde_json::json!(shown)),
                ("id".to_string(), serde_json::json!(9007199254740993u64)),
            ]);
            let pairs = build_mysql_pk_where(&pk_map, &float_columns).unwrap();
            assert_eq!(
                pairs,
                vec![
                    ("double_price".to_string(), serde_json::json!(shown)),
                    ("id".to_string(), serde_json::json!(9007199254740993u64)),
                    ("price".to_string(), serde_json::json!(widened)),
                ]
            );
        }
        for value in [
            serde_json::Value::Null,
            serde_json::json!("89.9"),
            serde_json::json!(true),
            serde_json::json!(1e100),
        ] {
            let pk_map = HashMap::from([("price".to_string(), value.clone())]);
            assert_eq!(
                build_mysql_pk_where(&pk_map, &float_columns).unwrap()[0].1,
                value
            );
        }
    }

    #[test]
    fn empty_pk_map_is_rejected() {
        let pk_map: HashMap<String, serde_json::Value> = HashMap::new();
        assert!(build_mysql_pk_where(&pk_map, &Default::default()).is_err());
    }
}

mod push_pk_condition_tests {
    use super::super::row_identity::{parse_decimal_precision, DecimalPrecision};
    use super::super::{push_pk_condition, TextProto};

    fn render(val: serde_json::Value) -> String {
        let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_pk_condition(&mut qb, "col", &val, TextProto::PREPARED, None).unwrap();
        qb.sql().to_string()
    }

    #[test]
    fn number_binds_with_equality() {
        assert_eq!(render(serde_json::json!(42)), "`col` = ?");
    }

    #[test]
    fn string_binds_with_equality() {
        assert_eq!(render(serde_json::json!("alice")), "`col` = ?");
    }

    #[test]
    fn binary_wire_value_binds_with_equality() {
        let wire_value = crate::drivers::common::encode_blob(&[
            0x55, 0x0e, 0x84, 0x00, 0xe2, 0x9b, 0x41, 0xd4, 0xa7, 0x16, 0x44, 0x66, 0x55, 0x44,
            0x00, 0x00,
        ]);
        assert_eq!(render(serde_json::json!(wire_value)), "`col` = ?");
    }

    #[test]
    fn binary_wire_value_inlines_hex_literal_in_text_protocol() {
        let wire_value = crate::drivers::common::encode_blob(&[0x00, 0x7f, 0xff]);
        let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_pk_condition(
            &mut qb,
            "col",
            &serde_json::json!(wire_value),
            TextProto::protocol_only(true),
            None,
        )
        .unwrap();
        assert_eq!(qb.sql(), "`col` = x'007fff'");
    }

    #[test]
    fn bool_binds_with_equality() {
        assert_eq!(render(serde_json::json!(true)), "`col` = ?");
    }

    // Keyless tables (#598) identify rows by all comparable columns, so a
    // pk_map entry may legitimately be NULL and must render as IS NULL.
    #[test]
    fn null_renders_is_null_without_binding() {
        assert_eq!(render(serde_json::Value::Null), "`col` IS NULL");
    }

    #[test]
    fn bool_inlines_literal_in_text_protocol() {
        let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_pk_condition(
            &mut qb,
            "col",
            &serde_json::json!(true),
            TextProto::protocol_only(true),
            None,
        )
        .unwrap();
        assert_eq!(qb.sql(), "`col` = TRUE");
    }

    #[test]
    fn array_value_is_rejected() {
        let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        assert!(push_pk_condition(
            &mut qb,
            "col",
            &serde_json::json!([1, 2]),
            TextProto::PREPARED,
            None
        )
        .is_err());
    }

    #[test]
    fn backtick_in_column_name_is_escaped() {
        let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_pk_condition(
            &mut qb,
            "a`b",
            &serde_json::Value::Null,
            TextProto::PREPARED,
            None,
        )
        .unwrap();
        assert_eq!(qb.sql(), "`a``b` IS NULL");
    }

    #[test]
    fn decimal_expected_value_preserves_precision_and_scale_in_text_protocol() {
        let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_pk_condition(
            &mut qb,
            "amount",
            &serde_json::json!("9007199254740992.01"),
            TextProto::protocol_only(true),
            Some(DecimalPrecision {
                precision: 20,
                scale: 2,
            }),
        )
        .unwrap();
        assert_eq!(
            qb.sql(),
            "`amount` = CAST('9007199254740992.01' AS DECIMAL(20,2))"
        );
    }

    #[test]
    fn decimal_expected_value_preserves_60_0_in_prepared_mode() {
        let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_pk_condition(
            &mut qb,
            "big_amount",
            &serde_json::json!("1234567890123456789012345678901234567890"),
            TextProto::PREPARED,
            Some(DecimalPrecision {
                precision: 60,
                scale: 0,
            }),
        )
        .unwrap();
        assert_eq!(qb.sql(), "`big_amount` = CAST(? AS DECIMAL(60,0))");
    }

    #[test]
    fn parse_decimal_precision_keeps_declared_or_falls_back_to_max() {
        assert_eq!(
            parse_decimal_precision(Some("60"), Some("0")),
            DecimalPrecision {
                precision: 60,
                scale: 0
            }
        );
        assert_eq!(
            parse_decimal_precision(Some("20"), Some("2")),
            DecimalPrecision {
                precision: 20,
                scale: 2
            }
        );
        assert_eq!(parse_decimal_precision(None, None), DecimalPrecision::MAX);
    }

    #[test]
    fn decimal_null_still_renders_is_null() {
        let mut qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_pk_condition(
            &mut qb,
            "amount",
            &serde_json::Value::Null,
            TextProto::protocol_only(true),
            Some(DecimalPrecision::MAX),
        )
        .unwrap();
        assert_eq!(qb.sql(), "`amount` IS NULL");
    }

    #[test]
    fn text_expected_condition_converts_column_to_utf8mb4_before_binary_cast() {
        use super::super::push_expected_condition;
        use super::super::row_identity::WhereColumnTypes;

        let mut col_types = WhereColumnTypes::default();
        col_types.text_columns.insert("note".to_string());

        let mut prepared_qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_expected_condition(
            &mut prepared_qb,
            "note",
            &serde_json::json!("café"),
            TextProto::PREPARED,
            &col_types,
        )
        .unwrap();
        assert_eq!(
            prepared_qb.sql(),
            "CAST(CONVERT(`note` USING utf8mb4) AS BINARY) = CAST(? AS BINARY)"
        );

        let mut text_qb = sqlx::QueryBuilder::<sqlx::MySql>::new("");
        push_expected_condition(
            &mut text_qb,
            "note",
            &serde_json::json!("café"),
            TextProto::protocol_only(true),
            &col_types,
        )
        .unwrap();
        assert_eq!(
            text_qb.sql(),
            "CAST(CONVERT(`note` USING utf8mb4) AS BINARY) = CAST('café' AS BINARY)"
        );
    }
}

mod multi_result_collector {
    use super::super::multi_result::ResultSetCollector;
    use serde_json::json;

    fn row(v: i64) -> Vec<serde_json::Value> {
        vec![json!(v)]
    }

    #[test]
    fn single_result_set_is_collected() {
        let mut c = ResultSetCollector::new(None);
        assert!(c.needs_columns());
        c.set_columns(vec!["id".to_string()]);
        assert!(!c.needs_columns());
        c.push_row(row(1));
        c.push_row(row(2));
        c.end_result_set();

        let sets = c.finish();
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].columns, vec!["id".to_string()]);
        assert_eq!(sets[0].rows.len(), 2);
        assert!(!sets[0].truncated);
    }

    #[test]
    fn multiple_result_sets_are_split_at_terminators() {
        let mut c = ResultSetCollector::new(None);
        for set in 0..3 {
            assert!(c.needs_columns());
            c.set_columns(vec![format!("col{set}")]);
            c.push_row(row(set));
            c.end_result_set();
        }

        let sets = c.finish();
        assert_eq!(sets.len(), 3);
        assert_eq!(sets[1].columns, vec!["col1".to_string()]);
        assert_eq!(sets[2].rows, vec![row(2)]);
    }

    #[test]
    fn empty_result_sets_are_dropped() {
        // A CALL emits a trailing OK packet that surfaces as an empty set;
        // rowless SELECTs are indistinguishable from it and dropped too.
        let mut c = ResultSetCollector::new(None);
        c.set_columns(vec!["id".to_string()]);
        c.push_row(row(1));
        c.end_result_set();
        c.end_result_set();
        c.end_result_set();

        let sets = c.finish();
        assert_eq!(sets.len(), 1);
    }

    #[test]
    fn no_rows_at_all_yields_no_sets() {
        let mut c = ResultSetCollector::new(None);
        c.end_result_set();
        assert!(c.finish().is_empty());
    }

    #[test]
    fn per_set_limit_truncates_each_set_independently() {
        let mut c = ResultSetCollector::new(Some(2));
        c.set_columns(vec!["id".to_string()]);
        c.push_row(row(1));
        assert!(!c.at_limit());
        c.push_row(row(2));
        assert!(c.at_limit());
        c.note_overflow_row();
        c.end_result_set();

        // The cap applies per result set: the next set starts fresh.
        c.set_columns(vec!["id".to_string()]);
        c.push_row(row(3));
        assert!(!c.at_limit());
        c.end_result_set();

        let sets = c.finish();
        assert_eq!(sets.len(), 2);
        assert_eq!(sets[0].rows.len(), 2);
        assert!(sets[0].truncated);
        assert_eq!(sets[1].rows.len(), 1);
        assert!(!sets[1].truncated);
    }

    #[test]
    fn push_row_beyond_limit_drops_row_and_marks_truncated() {
        let mut c = ResultSetCollector::new(Some(1));
        c.set_columns(vec!["id".to_string()]);
        c.push_row(row(1));
        c.push_row(row(2));
        c.end_result_set();

        let sets = c.finish();
        assert_eq!(sets[0].rows, vec![row(1)]);
        assert!(sets[0].truncated);
    }

    #[test]
    fn finish_flushes_an_unterminated_set() {
        // Defensive: a stream that ends without a final terminator must not
        // lose the in-flight rows.
        let mut c = ResultSetCollector::new(None);
        c.set_columns(vec!["id".to_string()]);
        c.push_row(row(1));

        let sets = c.finish();
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].rows.len(), 1);
    }
}

mod routine_management {
    use super::super::routines::{
        drop_routine_sql, routine_call_sql, routine_create_template, routine_edit_script,
        show_create_routine_sql,
    };
    use crate::models::RoutineCallArg;

    fn arg(name: &str, mode: &str, value: Option<&str>, is_raw: bool) -> RoutineCallArg {
        RoutineCallArg {
            name: name.to_string(),
            mode: mode.to_string(),
            value: value.map(|v| v.to_string()),
            is_raw,
        }
    }

    #[test]
    fn call_procedure_with_in_params_quotes_strings() {
        let sql = routine_call_sql(
            "sp_test",
            "PROCEDURE",
            &[arg("p_name", "IN", Some("O'Brien"), false)],
        );
        assert_eq!(sql, "CALL `sp_test`('O\\'Brien');");
    }

    #[test]
    fn call_procedure_raw_and_null_values() {
        let sql = routine_call_sql(
            "sp_test",
            "PROCEDURE",
            &[
                arg("p_id", "IN", Some("42"), true),
                arg("p_note", "IN", None, false),
            ],
        );
        assert_eq!(sql, "CALL `sp_test`(42, NULL);");
    }

    #[test]
    fn call_procedure_with_out_params_uses_session_vars() {
        let sql = routine_call_sql(
            "sp_out",
            "PROCEDURE",
            &[
                arg("p_in", "IN", Some("1"), true),
                arg("p_out", "OUT", None, false),
            ],
        );
        assert_eq!(sql, "CALL `sp_out`(1, @p_out);\nSELECT @p_out AS `p_out`;");
    }

    #[test]
    fn call_procedure_inout_sets_variable_first() {
        let sql = routine_call_sql(
            "sp_inout",
            "PROCEDURE",
            &[arg("p_counter", "INOUT", Some("5"), true)],
        );
        assert_eq!(
            sql,
            "SET @p_counter = 5;\nCALL `sp_inout`(@p_counter);\nSELECT @p_counter AS `p_counter`;"
        );
    }

    #[test]
    fn call_function_uses_select() {
        let sql = routine_call_sql("fn_add", "FUNCTION", &[arg("a", "IN", Some("2"), true)]);
        assert_eq!(sql, "SELECT `fn_add`(2) AS result;");
    }

    #[test]
    fn out_param_with_hostile_name_is_sanitized() {
        let sql = routine_call_sql(
            "sp",
            "PROCEDURE",
            &[arg("evil; DROP--", "OUT", None, false)],
        );
        assert!(sql.contains("@evilDROP"), "got: {sql}");
    }

    #[test]
    fn create_templates_wrap_in_delimiter() {
        for kind in ["PROCEDURE", "FUNCTION"] {
            let tpl = routine_create_template(kind);
            assert!(tpl.starts_with("DELIMITER //"), "{kind}: {tpl}");
            assert!(tpl.contains(&format!("CREATE {kind}")), "{kind}");
            assert!(tpl.trim_end().ends_with("DELIMITER ;"), "{kind}");
        }
    }

    #[test]
    fn edit_script_drops_then_recreates_in_delimiter_block() {
        let script = routine_edit_script(
            "sp_test",
            "PROCEDURE",
            "CREATE PROCEDURE `sp_test`()\nBEGIN\n    SELECT 1;\nEND",
        );
        assert!(script.starts_with("DROP PROCEDURE IF EXISTS `sp_test`;"));
        assert!(script.contains("DELIMITER //\nCREATE PROCEDURE"));
        assert!(script.contains("END//\nDELIMITER ;"));
    }

    #[test]
    fn drop_sql_escapes_identifier() {
        assert_eq!(
            drop_routine_sql("weird`name", "FUNCTION"),
            "DROP FUNCTION `weird``name`"
        );
    }

    #[test]
    fn show_create_qualifies_routine_with_schema() {
        assert_eq!(
            show_create_routine_sql("ppi", "laporanTertusukJarum", "PROCEDURE"),
            "SHOW CREATE PROCEDURE `ppi`.`laporanTertusukJarum`"
        );
        assert_eq!(
            show_create_routine_sql("aplikasi", "fn_add", "FUNCTION"),
            "SHOW CREATE FUNCTION `aplikasi`.`fn_add`"
        );
    }

    #[test]
    fn show_create_escapes_schema_and_name() {
        assert_eq!(
            show_create_routine_sql("weird`db", "weird`name", "procedure"),
            "SHOW CREATE PROCEDURE `weird``db`.`weird``name`"
        );
    }
}

/// Live coverage for `explain_query`'s fallback chain.
///
/// The parsers are unit-tested in `packages/explain/tests/parsers/`; what
/// needs a real server is the chain — which EXPLAIN variant a given version
/// accepts, and that each stage falls through to the next when its variant is
/// unavailable. MySQL 8.0.18+ takes the `EXPLAIN ANALYZE` text branch, MariaDB
/// 10.1+ the `ANALYZE FORMAT=JSON` branch, and both the `FORMAT=JSON` branch
/// when not analysing.
///
/// ```text
/// TABULARIS_TEST_MYSQL=1 cargo test live_mysql -- --ignored
/// TABULARIS_TEST_MYSQL=1 TABULARIS_TEST_MYSQL_PORT=3307 cargo test live_mysql -- --ignored
/// ```
#[cfg(test)]
mod live_explain_tests {
    use crate::drivers::mysql::explain::explain_query;
    use crate::models::{
        ConnectionParams, DatabaseSelection, ExplainQueryOutput, RawExplainOutput,
    };

    fn unwrap_raw(output: ExplainQueryOutput) -> RawExplainOutput {
        match output {
            ExplainQueryOutput::Raw { raw } => raw,
            ExplainQueryOutput::Plan { .. } => {
                panic!("a built-in driver must hand over a raw payload")
            }
        }
    }

    fn test_params() -> Option<ConnectionParams> {
        if std::env::var("TABULARIS_TEST_MYSQL").is_err() {
            return None;
        }

        Some(ConnectionParams {
            driver: "mysql".to_string(),
            host: Some(
                std::env::var("TABULARIS_TEST_MYSQL_HOST")
                    .unwrap_or_else(|_| "127.0.0.1".to_string()),
            ),
            port: Some(
                std::env::var("TABULARIS_TEST_MYSQL_PORT")
                    .ok()
                    .and_then(|p| p.parse().ok())
                    .unwrap_or(3306),
            ),
            username: Some(
                std::env::var("TABULARIS_TEST_MYSQL_USER").unwrap_or_else(|_| "root".to_string()),
            ),
            password: Some(
                std::env::var("TABULARIS_TEST_MYSQL_PASSWORD")
                    .unwrap_or_else(|_| "Tabularis_Demo_2026!".to_string()),
            ),
            database: DatabaseSelection::Single(
                std::env::var("TABULARIS_TEST_MYSQL_DB")
                    .unwrap_or_else(|_| "information_schema".to_string()),
            ),
            ssl_mode: Some("disabled".to_string()),
            ..Default::default()
        })
    }

    /// A query every MySQL and MariaDB build can explain without a schema.
    const QUERY: &str = "SELECT table_name FROM information_schema.tables WHERE table_schema = 'information_schema' ORDER BY table_name";

    #[tokio::test]
    #[ignore]
    async fn live_mysql_explain_without_analyze_returns_a_plan() {
        let Some(params) = test_params() else {
            eprintln!("skipping: set TABULARIS_TEST_MYSQL=1 to run this test");
            return;
        };

        let raw = unwrap_raw(
            explain_query(&params, QUERY, false, None)
                .await
                .expect("explain without analyze"),
        );

        assert_eq!(raw.engine, "mysql");
        assert_eq!(
            raw.original_query, QUERY,
            "every branch must stamp the statement it explained"
        );
        assert!(
            !raw.payload.trim().is_empty(),
            "the raw server output is what the frontend parses"
        );
        assert!(
            matches!(raw.format.as_str(), "mysql-json" | "mysql-tabular-rows"),
            "a non-analysing run takes a JSON or tabular branch, got {}",
            raw.format
        );
    }

    #[tokio::test]
    #[ignore]
    async fn live_mysql_explain_with_analyze_returns_actual_data() {
        let Some(params) = test_params() else {
            eprintln!("skipping: set TABULARIS_TEST_MYSQL=1 to run this test");
            return;
        };

        let raw = unwrap_raw(
            explain_query(&params, QUERY, true, None)
                .await
                .expect("explain with analyze"),
        );

        assert_eq!(raw.engine, "mysql");
        assert_eq!(raw.original_query, QUERY);

        // An analysing branch hands over either MySQL's `EXPLAIN ANALYZE`
        // text tree or MariaDB's `ANALYZE FORMAT=JSON` document; both carry
        // measured data the frontend parser surfaces as actual rows/time.
        match raw.format.as_str() {
            "mysql-analyze-text" => assert!(
                raw.payload.contains("actual time="),
                "the text tree must carry measured data — got {:?}",
                &raw.payload[..raw.payload.len().min(200)]
            ),
            "mysql-json" => assert!(
                raw.payload.contains("r_total_time_ms") || raw.payload.contains("r_rows"),
                "the MariaDB document must carry r_* actual fields — got {:?}",
                &raw.payload[..raw.payload.len().min(200)]
            ),
            other => panic!("an analysing run must take an analysing branch, got {other}"),
        }
    }

    #[tokio::test]
    #[ignore]
    async fn live_mysql_explain_falls_through_on_an_unexplainable_statement() {
        let Some(params) = test_params() else {
            eprintln!("skipping: set TABULARIS_TEST_MYSQL=1 to run this test");
            return;
        };

        // No branch can explain this; the chain must surface an error rather
        // than an empty plan.
        let result = explain_query(&params, "SELECT * FROM does_not_exist_xyz", false, None).await;

        assert!(result.is_err(), "unexplainable statement must error");
    }
}

/// Live checks that the query timeout and Stop end the statement on the
/// server, not just on the client. Each test looks for its own statement in
/// `information_schema.PROCESSLIST`.
///
/// ```text
/// TABULARIS_TEST_MYSQL=1 cargo test live_mysql_query_timeout -- --ignored
/// ```
#[cfg(test)]
mod live_mysql_query_timeout {
    use crate::models::{ConnectionParams, DatabaseSelection};
    use std::time::{Duration, Instant};

    fn test_params() -> Option<ConnectionParams> {
        if std::env::var("TABULARIS_TEST_MYSQL").is_err() {
            return None;
        }
        Some(ConnectionParams {
            driver: "mysql".to_string(),
            host: Some(
                std::env::var("TABULARIS_TEST_MYSQL_HOST")
                    .unwrap_or_else(|_| "127.0.0.1".to_string()),
            ),
            port: Some(
                std::env::var("TABULARIS_TEST_MYSQL_PORT")
                    .ok()
                    .and_then(|p| p.parse().ok())
                    .unwrap_or(3306),
            ),
            username: Some(
                std::env::var("TABULARIS_TEST_MYSQL_USER").unwrap_or_else(|_| "root".to_string()),
            ),
            password: Some(
                std::env::var("TABULARIS_TEST_MYSQL_PASSWORD")
                    .unwrap_or_else(|_| "Tabularis_Demo_2026!".to_string()),
            ),
            database: DatabaseSelection::Single(
                std::env::var("TABULARIS_TEST_MYSQL_DB")
                    .unwrap_or_else(|_| "information_schema".to_string()),
            ),
            ssl_mode: Some("disabled".to_string()),
            ..Default::default()
        })
    }

    /// Sleeps inside a `WHERE`, so both MySQL and MariaDB report error 1317
    /// when it is stopped. A bare `SELECT SLEEP(n)` returns 1 on MySQL instead.
    fn sleeping_query(marker: &str) -> String {
        format!("SELECT 1 FROM DUAL WHERE SLEEP(60) /* {marker} */")
    }

    /// Whether another connection is running a statement containing `marker`.
    async fn server_is_running(params: &ConnectionParams, marker: &str) -> bool {
        let pool = crate::pool_manager::get_mysql_pool_with_id(params, Some(marker))
            .await
            .expect("connect to test mysql");
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM information_schema.PROCESSLIST \
             WHERE ID <> CONNECTION_ID() AND COMMAND IN ('Query', 'Execute') \
             AND INSTR(INFO, ?) > 0",
        )
        .bind(marker)
        .fetch_one(&pool)
        .await
        .expect("read the process list");
        count > 0
    }

    async fn wait_until(params: &ConnectionParams, marker: &str, running: bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if server_is_running(params, marker).await == running {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    #[tokio::test]
    #[ignore]
    async fn live_mysql_query_timeout_stops_the_statement_on_the_server() {
        let Some(mut params) = test_params() else {
            eprintln!("skipping: set TABULARIS_TEST_MYSQL=1 to run this test");
            return;
        };
        let marker = "tabularis_989_mysql_timeout";
        // Each test gets its own pool: a pool outlives the runtime that made it.
        params.connection_id = Some(format!("{marker}_run"));
        params.query_timeout_secs = Some(1);
        let queries = vec![
            sleeping_query(marker),
            "SELECT 1 AS still_usable".to_string(),
        ];

        let start = Instant::now();
        let results = super::super::execute_batch(&params, &queries, None, 1, None, None)
            .await
            .expect("the batch completes");

        let elapsed = start.elapsed();
        assert!(elapsed < Duration::from_secs(10), "took {elapsed:?}");
        let error = results[0].error.as_deref().unwrap_or_default();
        assert!(
            error.contains("stopped after 1 s"),
            "unexpected error: {error}"
        );
        assert!(
            results[1].result.is_some(),
            "the connection is usable after the kill: {:?}",
            results[1].error
        );
        assert!(
            wait_until(&params, marker, false).await,
            "the server is still running the timed-out statement"
        );
    }

    #[tokio::test]
    #[ignore]
    async fn live_mysql_dropped_run_stops_the_statement_on_the_server() {
        let Some(mut params) = test_params() else {
            eprintln!("skipping: set TABULARIS_TEST_MYSQL=1 to run this test");
            return;
        };
        let marker = "tabularis_989_mysql_stop";
        params.connection_id = Some(format!("{marker}_run"));
        let query = sleeping_query(marker);

        // What the Stop button does: abort the task running the query.
        let run = {
            let params = params.clone();
            tokio::spawn(async move {
                super::super::execute_query(&params, &query, None, 1, None).await
            })
        };
        assert!(
            wait_until(&params, marker, true).await,
            "the statement never started"
        );
        run.abort();

        assert!(
            wait_until(&params, marker, false).await,
            "the server is still running the stopped statement"
        );
    }
}

/// The SRID attribute of a spatial column (MySQL 8).
mod spatial_srid_tests {
    use super::*;

    #[test]
    fn a_spatial_column_with_an_srid_keeps_it_in_its_full_type() {
        assert_eq!(
            mysql_spatial_srid_type("point", Some(4326)),
            Some("point SRID 4326".to_string())
        );
        assert_eq!(
            mysql_spatial_srid_type("polygon", Some(3857)),
            Some("polygon SRID 3857".to_string())
        );
        assert_eq!(
            mysql_spatial_srid_type("geometry", Some(4326)),
            Some("geometry SRID 4326".to_string())
        );
    }

    #[test]
    fn a_column_without_an_srid_keeps_its_plain_type() {
        // No attribute: the column takes a value of any reference system.
        assert_eq!(mysql_spatial_srid_type("point", None), None);
        // A column that is not spatial has no reference system.
        assert_eq!(mysql_spatial_srid_type("varchar(255)", Some(4326)), None);
        assert_eq!(mysql_spatial_srid_type("integer", Some(4326)), None);
    }

    #[test]
    fn a_column_with_an_explicit_zero_keeps_its_attribute() {
        // A column that declares `SRID 0` only takes a value of SRID 0, so
        // the attribute is part of its definition and is written back.
        assert_eq!(
            mysql_spatial_srid_type("point", Some(0)),
            Some("point SRID 0".to_string())
        );
        assert_eq!(
            mysql_spatial_srid_type("geometry", Some(0)),
            Some("geometry SRID 0".to_string())
        );
    }

    #[test]
    fn both_declarations_survive_the_metadata_path() {
        // MySQL reports `0` for a column that declares `SRID 0` and no value
        // at all for a column that declares none, so both declarations reach
        // the column definition the way the server wrote them.
        let rows = vec![Ok(("restricted".to_string(), Some(0)))];
        let found = mysql_spatial_srs_ids(rows).unwrap();
        let lookup = mysql_spatial_srs_lookup(true, Ok(found));
        assert_eq!(
            mysql_spatial_column_type("point", "restricted", &lookup),
            Some("point SRID 0".to_string())
        );
        // The plain column declares no reference system, so it keeps its
        // plain type.
        assert_eq!(mysql_spatial_column_type("point", "plain", &lookup), None);
    }

    #[test]
    fn a_row_that_reports_no_reference_system_fails_the_whole_lookup() {
        // A column whose reference system is unknown must not pass as a
        // column without one, so one row without a reference system fails the
        // whole lookup. The query keeps only the columns that have one, so
        // this is the guard against a server that reports it differently.
        let rows = vec![
            Ok(("p".to_string(), Some(4326))),
            Ok(("q".to_string(), None)),
        ];
        let found = mysql_spatial_srs_ids(rows);
        assert!(found.is_err());
        let lookup = mysql_spatial_srs_lookup(true, found);
        assert!(matches!(lookup, SpatialSrsLookup::Unknown));
        // Every spatial column is marked, not only the one that failed.
        assert_eq!(
            mysql_spatial_column_type("point", "p", &lookup),
            Some("point SRID unknown".to_string())
        );
    }

    #[test]
    fn a_row_that_could_not_be_read_fails_the_whole_lookup() {
        // A row the database could not decode makes the whole lookup fail: a
        // column whose reference system is unknown must not pass as a column
        // without one.
        let rows = vec![
            Ok(("p".to_string(), Some(4326))),
            Err("the row could not be decoded".to_string()),
        ];
        let found = mysql_spatial_srs_ids(rows);
        assert!(found.is_err());
        let lookup = mysql_spatial_srs_lookup(true, found);
        assert!(matches!(lookup, SpatialSrsLookup::Unknown));
        // Every spatial column is marked, not only the one that failed.
        assert_eq!(
            mysql_spatial_column_type("point", "p", &lookup),
            Some("point SRID unknown".to_string())
        );
    }

    #[test]
    fn a_reference_system_out_of_range_fails_the_whole_lookup() {
        let rows = vec![Ok(("p".to_string(), Some(u64::MAX)))];
        let found = mysql_spatial_srs_ids(rows);
        assert!(found.is_err());
        assert!(matches!(
            mysql_spatial_srs_lookup(true, found),
            SpatialSrsLookup::Unknown
        ));
    }

    #[test]
    fn a_read_reference_system_is_kept_by_column_name() {
        let rows = vec![
            Ok(("p".to_string(), Some(4326))),
            Ok(("q".to_string(), Some(0))),
        ];
        let found = mysql_spatial_srs_ids(rows).unwrap();
        assert_eq!(found.get("p"), Some(&4326));
        assert_eq!(found.get("q"), Some(&0));
    }

    #[test]
    fn a_failed_lookup_leaves_the_reference_system_unknown() {
        // The decision is pure, so the failed branch is covered without a
        // database: a query that failed marks every spatial column unknown.
        let lookup = mysql_spatial_srs_lookup(true, Err("no connection".to_string()));
        assert!(matches!(lookup, SpatialSrsLookup::Unknown));
        assert_eq!(
            mysql_spatial_column_type("point", "p", &lookup),
            Some("point SRID unknown".to_string())
        );
    }

    #[test]
    fn a_server_without_the_attribute_never_looks_the_reference_system_up() {
        let lookup = mysql_spatial_srs_lookup(false, Err("no connection".to_string()));
        assert!(matches!(lookup, SpatialSrsLookup::Unavailable));
        assert_eq!(mysql_spatial_column_type("point", "p", &lookup), None);
    }

    #[test]
    fn a_worked_lookup_keeps_the_reference_system() {
        let mut ids = std::collections::HashMap::new();
        ids.insert("p".to_string(), 4326);
        let lookup = mysql_spatial_srs_lookup(true, Ok(ids));
        assert!(matches!(lookup, SpatialSrsLookup::Known(_)));
        assert_eq!(
            mysql_spatial_column_type("point", "p", &lookup),
            Some("point SRID 4326".to_string())
        );
    }

    #[test]
    fn a_column_whose_reference_system_is_unknown_is_marked() {
        let lookup = SpatialSrsLookup::Unknown;
        assert_eq!(
            mysql_spatial_column_type("point", "p", &lookup),
            Some("point SRID unknown".to_string())
        );
        // A column that is not spatial has no reference system.
        assert_eq!(
            mysql_spatial_column_type("varchar(255)", "v", &lookup),
            None
        );
    }

    #[test]
    fn a_geometry_collection_column_is_marked_under_either_spelling() {
        // MySQL 8 reports a geometry collection column as `geomcollection`
        // (WL#2388), next to the `geometrycollection` spelling of the type
        // itself: both name a spatial column, so both are marked.
        let lookup = SpatialSrsLookup::Unknown;
        assert_eq!(
            mysql_spatial_column_type("geomcollection", "g", &lookup),
            Some("geomcollection SRID unknown".to_string())
        );
        assert_eq!(
            mysql_spatial_column_type("geometrycollection", "g", &lookup),
            Some("geometrycollection SRID unknown".to_string())
        );
    }

    #[test]
    fn a_geometry_collection_column_keeps_its_reference_system() {
        // The reference system of a geometry collection column is part of its
        // definition, so a statement that restates it keeps the attribute.
        let mut ids = std::collections::HashMap::new();
        ids.insert("g".to_string(), 4326);
        let lookup = SpatialSrsLookup::Known(ids);
        assert_eq!(
            mysql_spatial_column_type("geomcollection", "g", &lookup),
            Some("geomcollection SRID 4326".to_string())
        );
        assert_eq!(
            mysql_spatial_column_type("geometrycollection", "g", &lookup),
            Some("geometrycollection SRID 4326".to_string())
        );
    }

    #[test]
    fn a_server_without_the_attribute_keeps_the_plain_type() {
        let lookup = SpatialSrsLookup::Unavailable;
        assert_eq!(mysql_spatial_column_type("point", "p", &lookup), None);
    }

    #[test]
    fn a_read_reference_system_keeps_its_number() {
        let mut ids = std::collections::HashMap::new();
        ids.insert("p".to_string(), 4326);
        let lookup = SpatialSrsLookup::Known(ids);
        assert_eq!(
            mysql_spatial_column_type("point", "p", &lookup),
            Some("point SRID 4326".to_string())
        );
        // A column without a reference system keeps the plain type.
        assert_eq!(mysql_spatial_column_type("point", "q", &lookup), None);
    }

    #[test]
    fn only_mysql_8_has_the_srid_attribute() {
        assert!(mysql_supports_srs_lookup("8.0.36"));
        assert!(mysql_supports_srs_lookup("8.4.0"));
        assert!(mysql_supports_srs_lookup("9.1.0"));
        assert!(!mysql_supports_srs_lookup("5.7.44"));
        // MariaDB has no SRS_ID column, whatever its version says.
        assert!(!mysql_supports_srs_lookup("10.6.12-MariaDB"));
        assert!(!mysql_supports_srs_lookup("5.5.5-10.6.12-MariaDB"));
        assert!(!mysql_supports_srs_lookup(""));
    }

    #[test]
    fn the_lookup_starts_where_the_column_can_be_renamed_without_restating_it() {
        // `ALTER TABLE ... RENAME COLUMN` arrived with MySQL 8.0.3, and a
        // column whose reference system could not be read may only be renamed
        // without restating its definition. The lookup therefore starts
        // there: before it, the columns keep their plain type.
        assert!(mysql_supports_srs_lookup("8.0.3"));
        assert!(mysql_supports_srs_lookup("8.0.11"));
        assert!(mysql_supports_srs_lookup("8.0.36-0ubuntu0.22.04.1"));
        assert!(!mysql_supports_srs_lookup("8.0.2"));
        assert!(!mysql_supports_srs_lookup("8.0.0"));
        assert!(!mysql_supports_srs_lookup("8.0"));
        assert!(!mysql_supports_srs_lookup("8"));
    }
}

/// The ALTER of a spatial column whose reference system could not be read.
mod alter_column_with_unknown_srid_tests {
    use super::*;
    use crate::models::ColumnDefinition;

    /// A spatial column whose type carries the marker.
    fn column(name: &str) -> ColumnDefinition {
        ColumnDefinition {
            name: name.into(),
            data_type: "point SRID unknown".into(),
            is_nullable: true,
            is_pk: false,
            is_auto_increment: false,
            default_value: None,
            comment: None,
            on_update: None,
        }
    }

    #[tokio::test]
    async fn a_rename_does_not_restate_the_definition() {
        // A rename does not restate the definition, so the reference system
        // the column may have stays as it is.
        let sql = MysqlDriver::new()
            .get_alter_column_sql("t", column("p"), column("q"), None)
            .await
            .unwrap();
        assert_eq!(
            sql,
            vec!["ALTER TABLE `t` RENAME COLUMN `p` TO `q`".to_string()]
        );
    }

    #[tokio::test]
    async fn a_rename_that_also_changes_the_type_is_refused() {
        // The rename statement does not carry the type of the column, so a
        // changed type would be dropped with it: the change is refused
        // instead of being applied halfway.
        let old = column("p");
        let mut new = column("q");
        new.data_type = "varchar(255)".into();
        let error = MysqlDriver::new()
            .get_alter_column_sql("t", old, new, None)
            .await
            .unwrap_err();
        assert!(error.starts_with(crate::drivers::common::UNKNOWN_SRID_ERROR_CODE));
    }

    #[tokio::test]
    async fn a_rename_that_keeps_the_type_is_applied() {
        // The type of the column may not be restated, but it may stay as it
        // is: the rename is applied without it.
        let old = column("p");
        let new = column("q");
        let sql = MysqlDriver::new()
            .get_alter_column_sql("t", old, new, None)
            .await
            .unwrap();
        assert_eq!(
            sql,
            vec!["ALTER TABLE `t` RENAME COLUMN `p` TO `q`".to_string()]
        );
    }

    #[tokio::test]
    async fn a_type_change_is_refused() {
        // Restating the definition would drop the reference system, so the
        // statement is refused instead.
        let old = column("p");
        let mut new = column("p");
        new.data_type = "varchar(255)".into();
        let error = MysqlDriver::new()
            .get_alter_column_sql("t", old, new, None)
            .await
            .unwrap_err();
        assert!(error.starts_with(crate::drivers::common::UNKNOWN_SRID_ERROR_CODE));
    }

    #[tokio::test]
    async fn a_change_of_the_nullability_is_refused() {
        // The nullability of a MySQL column is changed by restating the
        // definition, which would drop the reference system.
        let old = column("p");
        let mut new = column("q");
        new.is_nullable = false;
        let error = MysqlDriver::new()
            .get_alter_column_sql("t", old, new, None)
            .await
            .unwrap_err();
        assert!(error.starts_with(crate::drivers::common::UNKNOWN_SRID_ERROR_CODE));
    }

    #[tokio::test]
    async fn a_change_of_the_comment_is_refused() {
        let old = column("p");
        let mut new = column("q");
        new.comment = Some("a note".into());
        let error = MysqlDriver::new()
            .get_alter_column_sql("t", old, new, None)
            .await
            .unwrap_err();
        assert!(error.starts_with(crate::drivers::common::UNKNOWN_SRID_ERROR_CODE));
    }

    #[tokio::test]
    async fn a_column_with_a_known_reference_system_is_restated() {
        // A column whose reference system is known keeps it in its type, so
        // the statement restates the definition as it is.
        let old = ColumnDefinition {
            name: "p".into(),
            data_type: "point SRID 4326".into(),
            is_nullable: true,
            is_pk: false,
            is_auto_increment: false,
            default_value: None,
            comment: None,
            on_update: None,
        };
        let mut new = old.clone();
        new.name = "q".into();
        let sql = MysqlDriver::new()
            .get_alter_column_sql("t", old, new, None)
            .await
            .unwrap();
        assert_eq!(
            sql,
            vec!["ALTER TABLE `t` CHANGE `p` `q` point SRID 4326 NULL".to_string()]
        );
    }
}

mod column_sources {
    use super::super::multi_result::{column_source_from_mysql, ResultSetCollector};
    use crate::models::ColumnSource;
    use serde_json::json;
    use sqlx::mysql::MySqlColumnSource;

    fn src(schema: &str, table: &str, alias: &str, column: &str) -> MySqlColumnSource {
        MySqlColumnSource {
            schema: schema.into(),
            table: table.into(),
            table_alias: alias.into(),
            column: column.into(),
        }
    }

    #[test]
    fn maps_schema_table_alias_and_original_column() {
        let got = column_source_from_mysql(&src("shop", "orders", "o", "id"));
        assert_eq!(
            got,
            ColumnSource {
                schema: Some("shop".into()),
                table: "orders".into(),
                column: "id".into(),
                table_alias: Some("o".into()),
            }
        );
    }

    #[test]
    fn empty_schema_and_alias_are_reported_as_absent() {
        let got = column_source_from_mysql(&src("", "orders", "", "id"));
        assert_eq!(got.schema, None);
        assert_eq!(got.table_alias, None);
    }

    #[test]
    fn collector_keeps_sources_aligned_with_columns_per_result_set() {
        let mut c = ResultSetCollector::new(None);
        c.set_columns(vec!["id".into(), "total".into()]);
        c.set_column_sources(vec![
            Some(column_source_from_mysql(&src(
                "shop", "orders", "orders", "id",
            ))),
            None,
        ]);
        c.push_row(vec![json!(1), json!(2)]);
        c.end_result_set();
        let sets = c.finish();
        assert_eq!(sets.len(), 1);
        assert_eq!(sets[0].column_sources.len(), sets[0].columns.len());
        assert_eq!(sets[0].column_sources[0].as_ref().unwrap().table, "orders");
        assert!(sets[0].column_sources[1].is_none());
    }
}

mod transactional_target_table {
    use super::super::stmt_classify::extract_transactional_target_table;

    #[test]
    fn extracts_unqualified_and_qualified_dml_targets() {
        assert_eq!(
            extract_transactional_target_table("INSERT INTO items (id) VALUES (1)"),
            Some((None, "items".into()))
        );
        assert_eq!(
            extract_transactional_target_table(
                "INSERT IGNORE INTO `shop`.`my``orders` (`id`) VALUES (1)"
            ),
            Some((Some("shop".into()), "my`orders".into()))
        );
        assert_eq!(
            extract_transactional_target_table(
                "-- header\n# note\n/* block */ REPLACE INTO logs VALUES (1)"
            ),
            Some((None, "logs".into()))
        );
        assert_eq!(
            extract_transactional_target_table("UPDATE `users` SET name = 'a' WHERE id = 1"),
            Some((None, "users".into()))
        );
        assert_eq!(
            extract_transactional_target_table("DELETE IGNORE FROM audit_log WHERE id = 1"),
            Some((None, "audit_log".into()))
        );
        assert_eq!(
            extract_transactional_target_table("SELECT * FROM items"),
            None
        );
    }

    #[test]
    fn implicit_commit_statements_are_rejected_while_dml_and_temp_tables_pass() {
        use super::super::stmt_classify::validate_transactional_mysql_statements;

        for bad in [
            "CREATE TABLE tmp_bad (id INT)",
            "-- lead\nDROP TABLE items",
            "ALTER TABLE items ADD COLUMN x INT",
            "TRUNCATE TABLE items",
            "RENAME TABLE a TO b",
            "LOCK TABLES items WRITE",
            "SET PASSWORD FOR 'u'@'%' = 'p'",
        ] {
            let err = validate_transactional_mysql_statements(&[
                "INSERT INTO items VALUES (1)".into(),
                bad.into(),
            ])
            .unwrap_err();
            assert!(
                err.contains("implicit commit"),
                "expected implicit commit rejection for {bad}, got: {err}"
            );
        }

        validate_transactional_mysql_statements(&[
            "CREATE TEMPORARY TABLE scratch (id INT)".into(),
            "INSERT INTO items VALUES (1)".into(),
            "UPDATE items SET name = 'ok' WHERE id = 1".into(),
            "DELETE FROM items WHERE id = 2".into(),
            "DROP TEMPORARY TABLE IF EXISTS scratch".into(),
        ])
        .unwrap();
    }
}
