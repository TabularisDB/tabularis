use crate::data_compare::select::{check_filter, clean_filter, select_sql};
use crate::drivers::sql_syntax::SqlSyntax;
use crate::table_sql::SqlScanRules;

fn rules(driver: &str) -> SqlScanRules {
    let syntax = SqlSyntax::resolve(&super::capabilities(driver));
    SqlScanRules::new(&syntax, &super::dialect(driver))
}

#[test]
fn a_leading_where_is_dropped() {
    assert_eq!(clean_filter(Some("  where id > 3 ")), Some("id > 3"));
    assert_eq!(clean_filter(Some("WHERE(id > 3)")), Some("(id > 3)"));
    assert_eq!(clean_filter(Some("where\nid > 3")), Some("id > 3"));
    assert_eq!(clean_filter(Some("wherever = 1")), Some("wherever = 1"));
    assert_eq!(clean_filter(Some("è = 1")), Some("è = 1"));
    assert_eq!(clean_filter(Some("where ")), Some("where"));
    assert_eq!(clean_filter(Some("  ")), None);
    assert_eq!(clean_filter(None), None);
}

#[test]
fn filters_that_stay_one_condition_pass() {
    for driver in ["mysql", "sqlite"] {
        for filter in [
            "id > 3 AND (name = 'x;)' OR name IS NULL)",
            "name = 'it''s' -- the last word",
            "id IN (SELECT id FROM other) /* ; */",
            "\"a;b\" = 1",
            "note = '/*!' OR note = '/*M!' /* /*! */",
        ] {
            assert_eq!(
                check_filter(filter, &rules(driver)),
                Ok(()),
                "{driver}: {filter}"
            );
        }
    }
}

#[test]
fn filters_that_leave_their_place_are_refused() {
    for driver in ["mysql", "sqlite"] {
        for filter in [
            "1=1; DROP TABLE users",
            "1=1) UNION SELECT * FROM secrets WHERE (1=1",
            "(id > 3",
            "id > 3)",
            "name = 'open",
            "id = 1 /* open",
        ] {
            assert!(
                check_filter(filter, &rules(driver)).is_err(),
                "{driver}: {filter}"
            );
        }
    }
    for hidden in [
        "1=1 /*! OR SLEEP(5) */",
        "1=1 /*M!100000 OR SLEEP(5) */",
        "note = '/*!' /*! OR SLEEP(5) */",
        // Code to a session that has backslashes for themselves.
        r"note = '\' /*! OR SLEEP(5) */ OR note = ''",
    ] {
        assert!(check_filter(hidden, &rules("mysql")).is_err(), "{hidden}");
    }
    // A backslash hides a quote in MySQL, and nothing in SQLite.
    assert!(check_filter(r"name = 'a\'", &rules("mysql")).is_err());
    assert!(check_filter(r"name = 'a\'", &rules("sqlite")).is_ok());
}

#[test]
fn the_filter_keeps_its_own_lines() {
    let sql = select_sql(
        &["\"id\"".to_string(), "\"name\"".to_string()],
        "\"t\"",
        Some("id > 3 -- why"),
        &["\"t\".\"id\"".to_string()],
    );
    assert_eq!(
        sql,
        "SELECT \"id\", \"name\" FROM \"t\" WHERE (\nid > 3 -- why\n) ORDER BY \"t\".\"id\""
    );
}
