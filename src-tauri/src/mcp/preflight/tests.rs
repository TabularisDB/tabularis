use super::preflight_skip_reason;
use crate::drivers::driver_trait::{DriverCapabilities, SqlDialect};

fn caps(dialect: Option<SqlDialect>) -> DriverCapabilities {
    DriverCapabilities {
        sql_dialect: dialect,
        ..Default::default()
    }
}

#[test]
fn a_single_read_or_dml_statement_is_explained() {
    for dialect in [
        None,
        Some(SqlDialect::Sqlite),
        Some(SqlDialect::Mysql),
        Some(SqlDialect::Postgres),
    ] {
        let caps = caps(dialect);
        assert_eq!(
            preflight_skip_reason("select", "SELECT * FROM t", &caps),
            None
        );
        assert_eq!(preflight_skip_reason("select", "SELECT 1;", &caps), None);
        assert_eq!(
            preflight_skip_reason("write", "DELETE FROM t WHERE id = 1", &caps),
            None
        );
        assert_eq!(
            preflight_skip_reason("write", "/* c */ UPDATE t SET x = 1", &caps),
            None
        );
    }
}

/// The classifier already calls these `unknown`; the pre-flight must not run
/// them whatever the verdict, because the EXPLAIN runs before approval.
#[test]
fn unknown_and_ddl_are_never_explained() {
    let caps = caps(Some(SqlDialect::Sqlite));
    for (kind, query) in [
        ("unknown", "SELECT 1; DELETE FROM t"),
        ("unknown", "ANALYZE DELETE FROM t"),
        ("unknown", "ANALYZE SELECT 1"),
        ("ddl", "DROP TABLE t"),
        ("ddl", "CREATE TABLE t (id INT)"),
    ] {
        assert!(
            preflight_skip_reason(kind, query, &caps).is_some(),
            "{kind} {query:?}"
        );
    }
}

/// Defence in depth: a driver-supplied verdict of `select`/`write` does not
/// let a multi-statement payload or an executing prefix reach the driver.
#[test]
fn a_trusted_verdict_does_not_admit_a_second_statement() {
    for (dialect, query) in [
        (Some(SqlDialect::Sqlite), "SELECT 1; DELETE FROM t"),
        (
            Some(SqlDialect::Sqlite),
            "DELETE FROM t WHERE id = 1;DELETE FROM t",
        ),
        (Some(SqlDialect::Mysql), "SELECT 1 # '\n; DELETE FROM t"),
        (Some(SqlDialect::Mysql), "SELECT 1; DROP TABLE t"),
        (
            Some(SqlDialect::Postgres),
            "SELECT 1; SELECT pg_terminate_backend(1)",
        ),
        (None, "SELECT 1; DELETE FROM t"),
    ] {
        let caps = caps(dialect);
        assert!(
            preflight_skip_reason("select", query, &caps).is_some(),
            "{dialect:?} {query:?}"
        );
        assert!(
            preflight_skip_reason("write", query, &caps).is_some(),
            "{dialect:?} {query:?}"
        );
    }
}

/// `EXPLAIN {query}` with a query starting `ANALYZE` (or `EXPLAIN`) becomes
/// an executing `EXPLAIN ANALYZE` on MySQL 8.0.18+.
#[test]
fn a_query_that_would_turn_the_prefix_into_explain_analyze_is_skipped() {
    let caps = caps(Some(SqlDialect::Mysql));
    for query in [
        "ANALYZE DELETE FROM t",
        "ANALYZE SELECT * FROM t",
        "EXPLAIN ANALYZE DELETE FROM t",
        "EXPLAIN ANALYSE DELETE FROM t",
        "  analyze select 1",
    ] {
        assert!(
            preflight_skip_reason("write", query, &caps).is_some(),
            "{query:?}"
        );
    }
}

/// A driver that classifies its own language is not read as SQL: its
/// verdict decides, and its read or write is explained by its own RPC.
#[test]
fn a_driver_that_classifies_its_own_language_is_trusted() {
    let caps = DriverCapabilities {
        query_classification: true,
        ..Default::default()
    };
    assert_eq!(
        preflight_skip_reason("select", "db.users.find({})", &caps),
        None
    );
    assert_eq!(
        preflight_skip_reason("write", "db.users.insertOne({})", &caps),
        None
    );
    assert!(
        preflight_skip_reason("unknown", "db.users.find({}); db.users.drop()", &caps).is_some()
    );
    assert!(preflight_skip_reason("ddl", "db.users.drop()", &caps).is_some());
}
