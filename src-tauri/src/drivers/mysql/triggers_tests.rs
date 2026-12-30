use super::{render_triggers, Trigger};

fn trigger(name: &str, sql_mode: &str, statement: &str) -> Trigger {
    Trigger {
        name: name.to_string(),
        sql_mode: sql_mode.to_string(),
        statement: statement.to_string(),
    }
}

#[test]
fn a_dump_without_triggers_gets_nothing() {
    assert_eq!(render_triggers(&[]), "");
}

#[test]
fn each_trigger_is_created_in_its_own_sql_mode() {
    let script = render_triggers(&[
        trigger(
            "a`a",
            "ANSI_QUOTES,NO_AUTO_CREATE_USER",
            "CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.x = 1; END",
        ),
        trigger(
            "b",
            "",
            "CREATE TRIGGER b BEFORE INSERT ON t FOR EACH ROW SET NEW.y = 2 -- two",
        ),
    ]);
    assert_eq!(
        script,
        "COMMIT;\n\
         SET @tabularis_sql_mode = @@SESSION.sql_mode;\n\
         DROP TRIGGER IF EXISTS `a``a`;\n\
         SET SESSION sql_mode = 'ANSI_QUOTES';\n\
         DELIMITER ;;\n\
         CREATE TRIGGER a BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.x = 1; END\n\
         ;;\n\
         DELIMITER ;\n\
         DROP TRIGGER IF EXISTS `b`;\n\
         SET SESSION sql_mode = '';\n\
         DELIMITER ;;\n\
         CREATE TRIGGER b BEFORE INSERT ON t FOR EACH ROW SET NEW.y = 2 -- two\n\
         ;;\n\
         DELIMITER ;\n\
         SET SESSION sql_mode = @tabularis_sql_mode;\n"
    );
}

#[test]
fn the_delimiter_does_not_occur_in_the_statement() {
    let script = render_triggers(&[trigger(
        "a",
        "",
        "CREATE TRIGGER a … SELECT ';;' INTO @x;; END",
    )]);
    assert!(
        script.contains("DELIMITER ;;;\nCREATE TRIGGER a"),
        "{script}"
    );
    assert!(script.contains("END\n;;;\nDELIMITER ;\n"), "{script}");
}
