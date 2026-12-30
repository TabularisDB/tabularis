use super::{collation_name, render_triggers, strip_database_qualifier, table_requested, Trigger};

#[test]
fn strips_the_source_database_from_a_trigger_header() {
    // name and ON table qualified, every quoting and spacing form.
    let cases = [
        (
            "CREATE DEFINER=`root`@`localhost` TRIGGER `src`.`trg` BEFORE INSERT ON `src`.`tbl` FOR EACH ROW SET @x = 1",
            "CREATE DEFINER=`root`@`localhost` TRIGGER `trg` BEFORE INSERT ON `tbl` FOR EACH ROW SET @x = 1",
        ),
        (
            "CREATE TRIGGER src.trg BEFORE INSERT ON src.tbl FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER trg BEFORE INSERT ON tbl FOR EACH ROW SET @x = 1",
        ),
        (
            "CREATE TRIGGER \"src\".\"trg\" AFTER UPDATE ON \"src\".\"tbl\" FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER \"trg\" AFTER UPDATE ON \"tbl\" FOR EACH ROW SET @x = 1",
        ),
        (
            "CREATE TRIGGER `src` . `trg` BEFORE INSERT ON `src` . `tbl` FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER `trg` BEFORE INSERT ON `tbl` FOR EACH ROW SET @x = 1",
        ),
        (
            "CREATE TRIGGER src /*c*/ . /*d*/ trg BEFORE INSERT ON src/*e*/./*f*/tbl FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER trg BEFORE INSERT ON tbl FOR EACH ROW SET @x = 1",
        ),
        (
            "CREATE TRIGGER IF NOT EXISTS src.trg BEFORE INSERT ON src.tbl FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER IF NOT EXISTS trg BEFORE INSERT ON tbl FOR EACH ROW SET @x = 1",
        ),
        (
            "create definer=`r`@`h` trigger SRC.TRG before insert on SRC.TBL for each row set @x = 1",
            "create definer=`r`@`h` trigger TRG before insert on TBL for each row set @x = 1",
        ),
        (
            "CREATE TRIGGER `база`.`триггер` BEFORE INSERT ON `база`.`таблица` FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER `триггер` BEFORE INSERT ON `таблица` FOR EACH ROW SET @x = 1",
        ),
        // A database name with a dot, a space, or a doubled backtick in it.
        (
            "CREATE TRIGGER `a.b`.`trg` BEFORE INSERT ON `a.b`.`tbl` FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER `trg` BEFORE INSERT ON `tbl` FOR EACH ROW SET @x = 1",
        ),
        (
            "CREATE TRIGGER `a b`.`trg` BEFORE INSERT ON `a b`.`tbl` FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER `trg` BEFORE INSERT ON `tbl` FOR EACH ROW SET @x = 1",
        ),
        (
            "CREATE TRIGGER `a``b`.`trg` BEFORE INSERT ON `a``b`.`tbl` FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER `trg` BEFORE INSERT ON `tbl` FOR EACH ROW SET @x = 1",
        ),
        // Only the ON table is qualified.
        (
            "CREATE TRIGGER trg BEFORE INSERT ON src.tbl FOR EACH ROW SET @x = 1",
            "CREATE TRIGGER trg BEFORE INSERT ON tbl FOR EACH ROW SET @x = 1",
        ),
    ];
    for (input, expected) in cases {
        assert_eq!(strip_database_qualifier(input), expected, "{input}");
    }
}

#[test]
fn leaves_the_body_and_unqualified_headers_untouched() {
    // `src.tbl` in the body (after FOR EACH ROW) is not a header name.
    let body = "CREATE TRIGGER src.trg BEFORE INSERT ON src.tbl FOR EACH ROW \
                SET @x = (SELECT c FROM src.tbl WHERE n = 'src.tbl')";
    assert_eq!(
        strip_database_qualifier(body),
        "CREATE TRIGGER trg BEFORE INSERT ON tbl FOR EACH ROW \
         SET @x = (SELECT c FROM src.tbl WHERE n = 'src.tbl')"
    );
    // A trigger-order clause after FOR EACH ROW keeps its qualified reference.
    let order =
        "CREATE TRIGGER src.trg BEFORE INSERT ON src.tbl FOR EACH ROW FOLLOWS src.other SET @x = 1";
    assert_eq!(
        strip_database_qualifier(order),
        "CREATE TRIGGER trg BEFORE INSERT ON tbl FOR EACH ROW FOLLOWS src.other SET @x = 1"
    );
    // Already unqualified, and non-trigger text: returned byte for byte.
    for unchanged in [
        "CREATE DEFINER=`root`@`localhost` TRIGGER `trg` BEFORE INSERT ON `tbl` FOR EACH ROW SET @x = 1",
        "CREATE TRIGGER trg BEFORE INSERT ON tbl FOR EACH ROW SET @x = 1",
        "SELECT 1",
    ] {
        assert_eq!(strip_database_qualifier(unchanged), unchanged, "{unchanged}");
    }
}

#[test]
fn table_match_follows_lower_case_table_names() {
    let tables = vec![
        "ORDERS".to_string(),
        "Items".to_string(),
        "ЗАКАЗЫ".to_string(),
    ];
    // `lower_case_table_names` not 0: the catalog name may differ in case,
    // folded with a Unicode lowercasing (so a non-Latin name matches too).
    assert!(table_requested(&tables, "orders", true));
    assert!(table_requested(&tables, "items", true));
    assert!(table_requested(&tables, "заказы", true));
    assert!(!table_requested(&tables, "people", true));
    // `lower_case_table_names` == 0: names are case-sensitive, so only an
    // exact spelling counts (two tables may differ only in case).
    assert!(!table_requested(&tables, "orders", false));
    assert!(table_requested(&tables, "ORDERS", false));
}

fn trigger(name: &str, sql_mode: &str, collation: &str, statement: &str) -> Trigger {
    Trigger {
        name: name.to_string(),
        sql_mode: sql_mode.to_string(),
        collation: collation.to_string(),
        statement: statement.to_string(),
    }
}

#[test]
fn a_dump_without_triggers_gets_nothing() {
    assert_eq!(render_triggers(&[]), "");
}

#[test]
fn each_trigger_is_created_in_its_own_mode_and_collation() {
    let script = render_triggers(&[
        trigger(
            "a`a",
            "ANSI_QUOTES,NO_AUTO_CREATE_USER",
            "utf8mb4_bin",
            "CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.x = 1; END",
        ),
        trigger(
            "b",
            "",
            "utf8mb4_0900_ai_ci",
            "CREATE TRIGGER b BEFORE INSERT ON t FOR EACH ROW SET NEW.y = 2 -- two",
        ),
    ]);
    assert_eq!(
        script,
        "COMMIT;\n\
         SET @tabularis_sql_mode = @@SESSION.sql_mode;\n\
         SET @tabularis_collation = @@SESSION.collation_connection;\n\
         DROP TRIGGER IF EXISTS `a``a`;\n\
         SET SESSION sql_mode = 'ANSI_QUOTES';\n\
         SET SESSION collation_connection = 'utf8mb4_bin';\n\
         DELIMITER ;;\n\
         CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.x = 1; END\n\
         ;;\n\
         DELIMITER ;\n\
         DROP TRIGGER IF EXISTS `b`;\n\
         SET SESSION sql_mode = '';\n\
         SET SESSION collation_connection = 'utf8mb4_0900_ai_ci';\n\
         DELIMITER ;;\n\
         CREATE TRIGGER b BEFORE INSERT ON t FOR EACH ROW SET NEW.y = 2 -- two\n\
         ;;\n\
         DELIMITER ;\n\
         SET SESSION sql_mode = @tabularis_sql_mode;\n\
         SET SESSION collation_connection = @tabularis_collation;\n"
    );
}

#[test]
fn the_delimiter_does_not_occur_in_the_statement() {
    let script = render_triggers(&[trigger(
        "a",
        "",
        "utf8mb4_general_ci",
        "CREATE TRIGGER a … SELECT ';;' INTO @x;; END",
    )]);
    assert!(
        script.contains("DELIMITER ;;;\nCREATE TRIGGER a"),
        "{script}"
    );
    assert!(script.contains("END\n;;;\nDELIMITER ;\n"), "{script}");
}

#[test]
fn an_unreadable_collation_is_skipped_rather_than_injected() {
    // A server value that is not a plain identifier is dropped, so it can
    // neither inject SQL nor emit a broken `SET` line.
    let script = render_triggers(&[trigger(
        "a",
        "",
        "utf8mb4_bin'; DROP TABLE users; --",
        "CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW SET NEW.x = 1",
    )]);
    assert!(
        !script.contains("collation_connection = 'utf8mb4_bin''"),
        "{script}"
    );
    assert!(!script.contains("DROP TABLE users"), "{script}");
    // The save/restore of the session value still brackets the block.
    assert!(script.contains("SET @tabularis_collation = @@SESSION.collation_connection;"));
    assert!(script.contains("SET SESSION collation_connection = @tabularis_collation;"));
}

#[test]
fn collation_name_accepts_only_plain_identifiers() {
    assert_eq!(collation_name("utf8mb4_bin"), Some("utf8mb4_bin"));
    assert_eq!(
        collation_name(" latin1_swedish_ci "),
        Some("latin1_swedish_ci")
    );
    assert_eq!(collation_name(""), None);
    assert_eq!(collation_name("a'b"), None);
    assert_eq!(collation_name("a b"), None);
}
