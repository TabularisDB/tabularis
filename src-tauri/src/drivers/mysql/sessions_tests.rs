use std::collections::HashSet;

use crate::models::{ServerSession, ServerSessionWait};

use super::{
    classify_mysql_wait_error_code, extract_set_role_statements, finalize_sessions, finalize_waits,
    non_empty_opt, parse_mysql_session_id, seconds_str_to_duration_ms, stale_session_ids,
    WaitQueryFailure, PROCESSLIST_SQL,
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
    assert_eq!(
        classify_mysql_wait_error_code(
            Some("1142"),
            "SELECT command denied to user 'reader'@'%' for table 'data_lock_waits'"
        ),
        WaitQueryFailure::InsufficientPrivileges
    );
    assert_eq!(
        classify_mysql_wait_error_code(Some("1227"), "Access denied; you need PROCESS privilege"),
        WaitQueryFailure::InsufficientPrivileges
    );
    assert_eq!(
        classify_mysql_wait_error_code(
            Some("1146"),
            "Table 'performance_schema.data_lock_waits' doesn't exist"
        ),
        WaitQueryFailure::MissingMetadata
    );
    assert_eq!(
        classify_mysql_wait_error_code(None, "Unknown table 'INNODB_LOCK_WAITS'"),
        WaitQueryFailure::MissingMetadata
    );
    assert_eq!(
        classify_mysql_wait_error_code(Some("2013"), "Lost connection to MySQL server"),
        WaitQueryFailure::Other
    );
}
