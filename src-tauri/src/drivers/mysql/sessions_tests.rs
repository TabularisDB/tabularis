use std::collections::HashSet;

use crate::models::{BlockingWaitsStatus, ServerSession, ServerSessionWait};

use super::{
    classify_mysql_wait_error, extract_set_role_statements, finalize_sessions, finalize_waits,
    non_empty_opt, parse_mysql_session_id, resolve_wait_query_outcomes, seconds_str_to_duration_ms,
    stale_session_ids, WaitQueryFailure, WaitQueryOutcome, PROCESSLIST_SQL,
};

fn sample_session(id: &str) -> ServerSession {
    ServerSession {
        id: id.to_string(),
        user: "root".to_string(),
        host: Some("127.0.0.1:40000".to_string()),
        database: Some("app".to_string()),
        command: Some("Sleep".to_string()),
        duration_ms: Some(1_000),
        state: None,
        query: None,
        is_current: false,
    }
}

#[test]
fn parses_valid_mysql_session_ids() {
    assert_eq!(parse_mysql_session_id("42"), Ok(42));
    assert_eq!(
        parse_mysql_session_id("  18446744073709551615 "),
        Ok(u64::MAX)
    );
}

#[test]
fn rejects_invalid_or_injected_mysql_session_ids() {
    for raw in [
        "",
        "   ",
        "-1",
        "42; DROP TABLE users",
        "abc",
        "18446744073709551616",
    ] {
        assert!(parse_mysql_session_id(raw).is_err(), "{raw}");
    }
}

#[test]
fn converts_processlist_seconds_to_duration_ms() {
    assert_eq!(seconds_str_to_duration_ms(Some("0")), Some(0));
    assert_eq!(seconds_str_to_duration_ms(Some("12")), Some(12_000));
    assert_eq!(seconds_str_to_duration_ms(Some("-3")), Some(0));
    assert_eq!(seconds_str_to_duration_ms(Some("not-a-number")), None);
    assert_eq!(seconds_str_to_duration_ms(None), None);
}

#[test]
fn drops_empty_optional_strings() {
    assert_eq!(non_empty_opt(Some(String::new())), None);
    assert_eq!(non_empty_opt(Some("Sleep".into())), Some("Sleep".into()));
}

#[test]
fn processlist_sql_excludes_observer_connection() {
    assert!(PROCESSLIST_SQL.contains("WHERE ID <> CONNECTION_ID()"));
    assert!(!PROCESSLIST_SQL.contains("ID = CONNECTION_ID()"));
}

#[test]
fn finalize_sessions_excludes_observer_and_marks_live_pool_connection_current() {
    let observer_id = 101;
    let pool_query_id = 102;
    let external_query_id = 103;
    let own_ids = HashSet::from([pool_query_id]);

    let result = finalize_sessions(
        vec![
            sample_session("101"),
            sample_session("102"),
            sample_session("103"),
        ],
        observer_id,
        &own_ids,
    );

    assert_eq!(result.len(), 2);
    assert!(result.iter().all(|s| s.id != observer_id.to_string()));

    let pool_row = result
        .iter()
        .find(|s| s.id == pool_query_id.to_string())
        .expect("pooled connection present");
    assert!(pool_row.is_current);

    let external_row = result
        .iter()
        .find(|s| s.id == external_query_id.to_string())
        .expect("external connection present");
    assert!(!external_row.is_current);
}

#[test]
fn stale_session_ids_only_prunes_retired_ids_not_concurrently_added_ones() {
    let known_before = HashSet::from([10, 20]);
    let live_snapshot = HashSet::from([20, 99]);
    let stale = stale_session_ids(&known_before, &live_snapshot);

    assert_eq!(stale, HashSet::from([10]));

    let mut registry = HashSet::from([10, 20, 30]);
    registry.retain(|id| !stale.contains(id));
    assert_eq!(registry, HashSet::from([20, 30]));
}

#[test]
fn extracts_only_set_role_statements_from_startup_script() {
    let script = "
        -- activate monitoring role
        SET ROLE 'session_admin';
        SET /* retain session role */ ROLE 'review_reader';
        SET/*inline*/ROLE 'compact_role';
        SET -- line comment
            ROLE 'after_line_comment';
        SET # hash comment
            ROLE ALL;
        INSERT INTO audit_log (note) VALUES ('SET ROLE fake;');
        /* another role */
        set   role ALL EXCEPT 'restricted';
        SET DEFAULT ROLE ALL TO CURRENT_USER;
        SET ROLE_OTHER = 1;
        SET @x = 1;
    ";
    let stmts = extract_set_role_statements(script);
    assert_eq!(stmts.len(), 6);
    assert!(stmts[0].contains("SET ROLE 'session_admin'"));
    assert!(stmts[1].contains("SET /* retain session role */ ROLE 'review_reader'"));
    assert!(stmts[2].contains("SET/*inline*/ROLE 'compact_role'"));
    assert!(stmts[3].contains("ROLE 'after_line_comment'"));
    assert!(stmts[4].contains("ROLE ALL"));
    assert!(stmts[5].contains("set   role ALL EXCEPT 'restricted'"));
    assert!(extract_set_role_statements("INSERT INTO t VALUES (1)").is_empty());
    assert!(extract_set_role_statements("SET /* comment */").is_empty());
    assert!(extract_set_role_statements("SET ROLE").is_empty());
}

#[test]
fn finalize_waits_deduplicates_filters_self_and_observer_and_sorts() {
    let raw = vec![
        ("21".into(), "14".into()),
        ("14".into(), "8".into()),
        ("21".into(), "14".into()), // duplicate
        ("14".into(), "14".into()), // self-edge
        ("99".into(), "8".into()),  // observer waiting
        ("21".into(), "99".into()), // observer blocking
        ("bad".into(), "8".into()), // invalid id
        ("21".into(), "15".into()), // second blocker for 21
    ];
    let waits = finalize_waits(raw, 99);
    assert_eq!(
        waits,
        vec![
            ServerSessionWait {
                waiting_session_id: "14".into(),
                blocking_session_id: "8".into(),
            },
            ServerSessionWait {
                waiting_session_id: "21".into(),
                blocking_session_id: "14".into(),
            },
            ServerSessionWait {
                waiting_session_id: "21".into(),
                blocking_session_id: "15".into(),
            },
        ]
    );
}

#[test]
fn classifies_mysql_wait_query_privilege_and_missing_metadata_errors() {
    // Realistic (MySQL error number, SQLSTATE, message) tuples matching MySqlDatabaseError
    assert_eq!(
        classify_mysql_wait_error(Some(1142), Some("42000"), "non-matching localized text"),
        WaitQueryFailure::InsufficientPrivileges
    );
    assert_eq!(
        classify_mysql_wait_error(Some(1227), Some("42000"), "non-matching localized text"),
        WaitQueryFailure::InsufficientPrivileges
    );
    assert_eq!(
        classify_mysql_wait_error(Some(1146), Some("42S02"), "non-matching localized text"),
        WaitQueryFailure::MissingMetadata
    );
    // SQLSTATE fallback when numeric code is unavailable
    assert_eq!(
        classify_mysql_wait_error(None, Some("42S02"), "missing table"),
        WaitQueryFailure::MissingMetadata
    );
    assert_eq!(
        classify_mysql_wait_error(
            None,
            Some("42000"),
            "SELECT command denied to user 'reader'@'%' for table 'data_lock_waits'"
        ),
        WaitQueryFailure::InsufficientPrivileges
    );
    // Generic SQLSTATE 42000 syntax error without privilege keywords stays Other
    assert_eq!(
        classify_mysql_wait_error(
            Some(1064),
            Some("42000"),
            "You have an error in your SQL syntax"
        ),
        WaitQueryFailure::Other
    );
    // Transient / transport error stays Other
    assert_eq!(
        classify_mysql_wait_error(Some(2013), Some("HY000"), "Lost connection to MySQL server"),
        WaitQueryFailure::Other
    );
}

#[test]
fn resolves_primary_and_fallback_wait_query_outcomes() {
    // Primary rows succeed directly
    let ok = resolve_wait_query_outcomes(
        WaitQueryOutcome::Rows(vec![("11".into(), "10".into()), ("99".into(), "10".into())]),
        None,
        99,
    );
    assert_eq!(ok.status, BlockingWaitsStatus::Available);
    assert_eq!(ok.waits.len(), 1);
    assert_eq!(ok.waits[0].waiting_session_id, "11");
    assert_eq!(ok.waits[0].blocking_session_id, "10");

    // performance_schema=OFF on MySQL 8+ (legacy INNODB_LOCK_WAITS missing) -> Unavailable
    let ps_off_mysql8 = resolve_wait_query_outcomes(
        WaitQueryOutcome::Disabled("performance_schema is disabled on this MySQL server".into()),
        Some(WaitQueryOutcome::Failed(
            WaitQueryFailure::MissingMetadata,
            "Unknown table 'INNODB_LOCK_WAITS'".into(),
        )),
        99,
    );
    assert_eq!(ps_off_mysql8.status, BlockingWaitsStatus::Unavailable);
    assert!(ps_off_mysql8
        .message
        .as_deref()
        .unwrap_or("")
        .contains("performance_schema is disabled"));

    // performance_schema=OFF on MySQL 5.7 where INNODB_LOCK_WAITS succeeds -> Available
    let ps_off_mysql57 = resolve_wait_query_outcomes(
        WaitQueryOutcome::Disabled("performance_schema is disabled".into()),
        Some(WaitQueryOutcome::Rows(vec![("12".into(), "10".into())])),
        99,
    );
    assert_eq!(ps_off_mysql57.status, BlockingWaitsStatus::Available);
    assert_eq!(ps_off_mysql57.waits.len(), 1);

    // Primary denied + fallback missing -> preserve InsufficientPrivileges
    let denied = resolve_wait_query_outcomes(
        WaitQueryOutcome::Failed(
            WaitQueryFailure::InsufficientPrivileges,
            "SELECT command denied".into(),
        ),
        Some(WaitQueryOutcome::Failed(
            WaitQueryFailure::MissingMetadata,
            "Unknown table".into(),
        )),
        99,
    );
    assert_eq!(denied.status, BlockingWaitsStatus::InsufficientPrivileges);

    // Primary denied + fallback timeout -> Unavailable (do not mask transient failure)
    let denied_then_timeout = resolve_wait_query_outcomes(
        WaitQueryOutcome::Failed(
            WaitQueryFailure::InsufficientPrivileges,
            "SELECT command denied".into(),
        ),
        Some(WaitQueryOutcome::TimedOut),
        99,
    );
    assert_eq!(denied_then_timeout.status, BlockingWaitsStatus::Unavailable);

    // Primary missing + fallback denied -> InsufficientPrivileges
    let missing_then_denied = resolve_wait_query_outcomes(
        WaitQueryOutcome::Failed(WaitQueryFailure::MissingMetadata, "doesn't exist".into()),
        Some(WaitQueryOutcome::Failed(
            WaitQueryFailure::InsufficientPrivileges,
            "Access denied".into(),
        )),
        99,
    );
    assert_eq!(
        missing_then_denied.status,
        BlockingWaitsStatus::InsufficientPrivileges
    );
}
