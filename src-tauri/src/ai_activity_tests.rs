#[cfg(test)]
mod tests {
    use crate::ai_activity::{
        append_and_rotate_in, append_event_in, classify_query_kind,
        classify_query_kind_for_dialect, clear_in, compute_or_rotate_session_id_in,
        load_session_state_in, read_events_in, read_session_events_in, read_sessions_in,
        rotate_if_needed_in, save_session_state_in, set_client_hint_in, strip_strings_and_comments,
        to_local_rfc3339, AiActivityEvent, EventFilter, SessionState,
    };
    use crate::drivers::driver_trait::SqlDialect;
    use std::path::Path;
    use tempfile::TempDir;

    fn make_event(id: &str, session_id: &str, tool: &str, ts: &str) -> AiActivityEvent {
        AiActivityEvent {
            id: id.to_string(),
            session_id: session_id.to_string(),
            timestamp: ts.to_string(),
            tool: tool.to_string(),
            connection_id: Some("conn-1".to_string()),
            connection_name: Some("local".to_string()),
            database: None,
            query: Some("SELECT 1".to_string()),
            query_kind: Some("select".to_string()),
            duration_ms: 5,
            status: "success".to_string(),
            rows: Some(1),
            error: None,
            client_hint: Some("claude-desktop".to_string()),
            approval_id: None,
            preview_sql: None,
            preview_stale: None,
            undo: None,
            undo_of: None,
        }
    }

    fn append(dir: &Path, ev: AiActivityEvent) {
        append_event_in(dir, &ev).expect("append");
    }

    // -----------------------------------------------------------------------
    // Append + read roundtrip
    // -----------------------------------------------------------------------

    #[test]
    fn append_then_read_returns_same_event() {
        let tmp = TempDir::new().unwrap();
        let ev = make_event("a", "sess-1", "list_tables", "2026-04-24T10:00:00Z");
        append(tmp.path(), ev.clone());
        let read = read_events_in(tmp.path(), &EventFilter::default()).unwrap();
        assert_eq!(read.len(), 1);
        assert_eq!(read[0], ev);
    }

    #[test]
    fn the_preview_fields_are_optional_in_the_log() {
        let without = make_event("a", "s", "run_query", "2026-04-24T10:00:00Z");
        let line = serde_json::to_string(&without).unwrap();
        // An entry without a preview looks like one from an older build.
        assert!(!line.contains("preview"), "{line}");
        assert_eq!(
            serde_json::from_str::<AiActivityEvent>(&line).unwrap(),
            without
        );

        let with = AiActivityEvent {
            preview_sql: Some("SELECT 1".to_string()),
            preview_stale: Some(true),
            ..without
        };
        let line = serde_json::to_string(&with).unwrap();
        assert!(line.contains("\"previewSql\":\"SELECT 1\""), "{line}");
        assert!(line.contains("\"previewStale\":true"), "{line}");
    }

    #[test]
    fn read_returns_events_in_chronological_order() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            make_event("1", "s", "run_query", "2026-04-24T10:00:00Z"),
        );
        append(
            tmp.path(),
            make_event("2", "s", "run_query", "2026-04-24T10:01:00Z"),
        );
        append(
            tmp.path(),
            make_event("3", "s", "run_query", "2026-04-24T10:02:00Z"),
        );
        let events = read_events_in(tmp.path(), &EventFilter::default()).unwrap();
        let ids: Vec<&str> = events.iter().map(|e| e.id.as_str()).collect();
        assert_eq!(ids, vec!["1", "2", "3"]);
    }

    #[test]
    fn read_skips_unparsable_lines() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            make_event("ok", "s", "list_tables", "2026-04-24T10:00:00Z"),
        );
        let path = tmp.path().join("ai_activity.jsonl");
        let mut content = std::fs::read_to_string(&path).unwrap();
        content.push_str("not-json\n\n{}\n");
        std::fs::write(&path, content).unwrap();
        let events = read_events_in(tmp.path(), &EventFilter::default()).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "ok");
    }

    // -----------------------------------------------------------------------
    // Filters
    // -----------------------------------------------------------------------

    #[test]
    fn filter_by_session_id() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            make_event("a", "s1", "run_query", "2026-04-24T10:00:00Z"),
        );
        append(
            tmp.path(),
            make_event("b", "s2", "run_query", "2026-04-24T10:01:00Z"),
        );
        let f = EventFilter {
            session_id: Some("s2".into()),
            ..Default::default()
        };
        let events = read_events_in(tmp.path(), &f).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "b");
    }

    #[test]
    fn filter_by_connection_id() {
        let tmp = TempDir::new().unwrap();
        let mut a = make_event("a", "s", "run_query", "2026-04-24T10:00:00Z");
        a.connection_id = Some("c1".into());
        let mut b = make_event("b", "s", "run_query", "2026-04-24T10:01:00Z");
        b.connection_id = Some("c2".into());
        append(tmp.path(), a);
        append(tmp.path(), b);
        let f = EventFilter {
            connection_id: Some("c2".into()),
            ..Default::default()
        };
        let events = read_events_in(tmp.path(), &f).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "b");
    }

    #[test]
    fn filter_by_tool() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            make_event("a", "s", "list_tables", "2026-04-24T10:00:00Z"),
        );
        append(
            tmp.path(),
            make_event("b", "s", "run_query", "2026-04-24T10:01:00Z"),
        );
        let f = EventFilter {
            tool: Some("run_query".into()),
            ..Default::default()
        };
        let events = read_events_in(tmp.path(), &f).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "b");
    }

    #[test]
    fn filter_by_status() {
        let tmp = TempDir::new().unwrap();
        let mut a = make_event("a", "s", "run_query", "2026-04-24T10:00:00Z");
        a.status = "error".into();
        let b = make_event("b", "s", "run_query", "2026-04-24T10:01:00Z");
        append(tmp.path(), a);
        append(tmp.path(), b);
        let f = EventFilter {
            status: Some("error".into()),
            ..Default::default()
        };
        let events = read_events_in(tmp.path(), &f).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "a");
    }

    #[test]
    fn filter_by_query_contains_is_case_insensitive() {
        let tmp = TempDir::new().unwrap();
        let mut a = make_event("a", "s", "run_query", "2026-04-24T10:00:00Z");
        a.query = Some("SELECT * FROM ORDERS".into());
        let mut b = make_event("b", "s", "run_query", "2026-04-24T10:01:00Z");
        b.query = Some("SELECT * FROM users".into());
        append(tmp.path(), a);
        append(tmp.path(), b);
        let f = EventFilter {
            query_contains: Some("orders".into()),
            ..Default::default()
        };
        let events = read_events_in(tmp.path(), &f).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "a");
    }

    #[test]
    fn filter_by_since_until_range() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            make_event("1", "s", "run_query", "2026-04-24T09:00:00Z"),
        );
        append(
            tmp.path(),
            make_event("2", "s", "run_query", "2026-04-24T10:00:00Z"),
        );
        append(
            tmp.path(),
            make_event("3", "s", "run_query", "2026-04-24T11:00:00Z"),
        );
        let f = EventFilter {
            since: Some("2026-04-24T10:00:00Z".into()),
            until: Some("2026-04-24T10:30:00Z".into()),
            ..Default::default()
        };
        let events = read_events_in(tmp.path(), &f).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].id, "2");
    }

    // -----------------------------------------------------------------------
    // Sessions grouping
    // -----------------------------------------------------------------------

    #[test]
    fn read_sessions_groups_by_session_id() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            make_event("1", "s1", "list_tables", "2026-04-24T10:00:00Z"),
        );
        append(
            tmp.path(),
            make_event("2", "s1", "run_query", "2026-04-24T10:05:00Z"),
        );
        append(
            tmp.path(),
            make_event("3", "s2", "run_query", "2026-04-24T11:00:00Z"),
        );
        append(
            tmp.path(),
            make_event("4", "s1", "start_query", "2026-04-24T10:04:00Z"),
        );
        let sessions = read_sessions_in(tmp.path()).unwrap();
        assert_eq!(sessions.len(), 2);
        let s1 = sessions.iter().find(|s| s.session_id == "s1").unwrap();
        assert_eq!(s1.event_count, 3);
        assert_eq!(s1.run_query_count, 2, "background queries count too");
        assert_eq!(s1.started_at, "2026-04-24T10:00:00Z");
        assert_eq!(s1.ended_at, "2026-04-24T10:05:00Z");
    }

    #[test]
    fn read_session_events_filters_and_sorts() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            make_event("a", "x", "run_query", "2026-04-24T10:01:00Z"),
        );
        append(
            tmp.path(),
            make_event("b", "x", "run_query", "2026-04-24T10:00:00Z"),
        );
        append(
            tmp.path(),
            make_event("c", "y", "run_query", "2026-04-24T10:02:00Z"),
        );
        let events = read_session_events_in(tmp.path(), "x").unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].id, "b");
        assert_eq!(events[1].id, "a");
    }

    // -----------------------------------------------------------------------
    // Rotation
    // -----------------------------------------------------------------------

    #[test]
    fn rotation_triggers_when_threshold_reached() {
        let tmp = TempDir::new().unwrap();
        for i in 0..5 {
            append(
                tmp.path(),
                make_event(&i.to_string(), "s", "run_query", "2026-04-24T10:00:00Z"),
            );
        }
        let rotated = rotate_if_needed_in(tmp.path(), 5).unwrap();
        assert!(rotated);
        assert!(tmp.path().join("ai_activity.1.jsonl").exists());
        assert!(!tmp.path().join("ai_activity.jsonl").exists());
    }

    #[test]
    fn rotation_no_op_below_threshold() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            make_event("0", "s", "run_query", "2026-04-24T10:00:00Z"),
        );
        let rotated = rotate_if_needed_in(tmp.path(), 100).unwrap();
        assert!(!rotated);
        assert!(tmp.path().join("ai_activity.jsonl").exists());
        assert!(!tmp.path().join("ai_activity.1.jsonl").exists());
    }

    #[test]
    fn rotation_keeps_5_archived_files_max() {
        let tmp = TempDir::new().unwrap();
        // Trigger 7 rotations; only 5 archives should remain (1..=5).
        for cycle in 0..7 {
            for i in 0..3 {
                append(
                    tmp.path(),
                    make_event(
                        &format!("{}-{}", cycle, i),
                        "s",
                        "run_query",
                        "2026-04-24T10:00:00Z",
                    ),
                );
            }
            rotate_if_needed_in(tmp.path(), 3).unwrap();
        }
        for i in 1..=5 {
            assert!(
                tmp.path().join(format!("ai_activity.{}.jsonl", i)).exists(),
                "archive {} should exist",
                i
            );
        }
        assert!(!tmp.path().join("ai_activity.6.jsonl").exists());
    }

    #[test]
    fn read_includes_archived_events_oldest_first() {
        let tmp = TempDir::new().unwrap();
        for i in 0..3 {
            append(
                tmp.path(),
                make_event(
                    &format!("old-{}", i),
                    "s",
                    "run_query",
                    "2026-04-24T09:00:00Z",
                ),
            );
        }
        rotate_if_needed_in(tmp.path(), 3).unwrap();
        append(
            tmp.path(),
            make_event("new", "s", "run_query", "2026-04-24T10:00:00Z"),
        );
        let events = read_events_in(tmp.path(), &EventFilter::default()).unwrap();
        assert_eq!(events.len(), 4);
        assert_eq!(events.first().unwrap().id, "old-0");
        assert_eq!(events.last().unwrap().id, "new");
    }

    #[test]
    fn clear_removes_active_and_archived_files() {
        let tmp = TempDir::new().unwrap();
        for i in 0..3 {
            append(
                tmp.path(),
                make_event(&i.to_string(), "s", "run_query", "2026-04-24T10:00:00Z"),
            );
        }
        rotate_if_needed_in(tmp.path(), 3).unwrap();
        append(
            tmp.path(),
            make_event("z", "s", "run_query", "2026-04-24T11:00:00Z"),
        );
        clear_in(tmp.path()).unwrap();
        assert!(!tmp.path().join("ai_activity.jsonl").exists());
        assert!(!tmp.path().join("ai_activity.1.jsonl").exists());
        let events = read_events_in(tmp.path(), &EventFilter::default()).unwrap();
        assert!(events.is_empty());
    }

    // -----------------------------------------------------------------------
    // strip_strings_and_comments
    // -----------------------------------------------------------------------

    #[test]
    fn strip_removes_line_comments() {
        let s = strip_strings_and_comments("SELECT 1 -- DROP TABLE t\nFROM x");
        assert!(!s.to_uppercase().contains("DROP"));
        assert!(s.contains("FROM"));
    }

    #[test]
    fn strip_removes_block_comments() {
        let s = strip_strings_and_comments("SELECT /* DELETE FROM y */ 1");
        assert!(!s.to_uppercase().contains("DELETE"));
    }

    #[test]
    fn strip_handles_unterminated_block_comment() {
        let s = strip_strings_and_comments("SELECT 1 /* DELETE");
        assert!(!s.to_uppercase().contains("DELETE"));
    }

    #[test]
    fn strip_removes_single_quoted_strings() {
        let s = strip_strings_and_comments("SELECT 'DROP TABLE x' FROM t");
        assert!(!s.to_uppercase().contains("DROP TABLE"));
        assert!(s.contains("FROM"));
    }

    #[test]
    fn strip_handles_escaped_single_quote() {
        let s = strip_strings_and_comments("SELECT 'it''s ok DELETE' FROM t");
        assert!(!s.to_uppercase().contains("DELETE"));
    }

    #[test]
    fn strip_removes_double_quoted_identifiers() {
        let s = strip_strings_and_comments("SELECT \"DROP\" FROM t");
        assert!(!s.contains("\"DROP\""));
    }

    #[test]
    fn strip_removes_backtick_identifiers() {
        let s = strip_strings_and_comments("SELECT `DELETE` FROM t");
        assert!(!s.contains("`DELETE`"));
    }

    // -----------------------------------------------------------------------
    // classify_query_kind
    // -----------------------------------------------------------------------

    #[test]
    fn classify_select() {
        assert_eq!(classify_query_kind("SELECT 1"), "select");
        assert_eq!(classify_query_kind("  select * from t"), "select");
        assert_eq!(classify_query_kind("SHOW TABLES"), "select");
        assert_eq!(classify_query_kind("EXPLAIN SELECT 1"), "select");
        assert_eq!(classify_query_kind("DESCRIBE users"), "select");
        assert_eq!(classify_query_kind("DESC users"), "select");
        assert_eq!(classify_query_kind("PRAGMA table_info(t)"), "select");
        assert_eq!(classify_query_kind("VALUES (1), (2)"), "select");
    }

    #[test]
    fn classify_write() {
        assert_eq!(classify_query_kind("INSERT INTO t VALUES (1)"), "write");
        assert_eq!(classify_query_kind("UPDATE t SET x = 1"), "write");
        assert_eq!(classify_query_kind("DELETE FROM t"), "write");
        assert_eq!(classify_query_kind("MERGE INTO t USING s ON ..."), "write");
        assert_eq!(classify_query_kind("REPLACE INTO t VALUES (1)"), "write");
    }

    #[test]
    fn classify_read_statements_with_side_effects_as_non_read_only() {
        for query in [
            "WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d",
            "SELECT * INTO t2 FROM users",
            "SELECT * INTO OUTFILE '/tmp/export' FROM users",
            "PRAGMA user_version = 42",
            "PRAGMA writable_schema = 1",
            "SELECT pg_terminate_backend(123)",
            "SELECT \"pg_terminate_backend\"(123)",
            "SELECT lo_export(1, '/tmp/export')",
            "SELECT pg_read_file('/etc/passwd')",
            "SELECT dblink_exec('conn', 'DELETE FROM users')",
            "SELECT nextval('dangerous_sequence')",
        ] {
            assert_ne!(classify_query_kind(query), "select", "{query}");
        }
    }

    #[test]
    fn classify_ddl() {
        assert_eq!(classify_query_kind("CREATE TABLE t (id INT)"), "ddl");
        assert_eq!(
            classify_query_kind(
                "CREATE PROCEDURE tabularis_fix_test_proc()\n\
                 BEGIN\n\
                   SELECT 1 AS ok;\n\
                 END"
            ),
            "ddl"
        );
        assert_eq!(
            classify_query_kind(
                "CREATE FUNCTION tabularis_fix_test_fn() RETURNS INT\n\
                 BEGIN\n\
                   RETURN 1;\n\
                 END;"
            ),
            "ddl"
        );
        assert_eq!(
            classify_query_kind(
                "CREATE TRIGGER tabularis_fix_test_trigger BEFORE INSERT ON t\n\
                 FOR EACH ROW\n\
                 BEGIN\n\
                   SET NEW.id = NEW.id;\n\
                 END;"
            ),
            "ddl"
        );
        assert_eq!(
            classify_query_kind(
                "CREATE EVENT tabularis_fix_test_event\n\
                 ON SCHEDULE EVERY 1 DAY\n\
                 DO\n\
                 BEGIN\n\
                   SELECT 1;\n\
                 END;"
            ),
            "ddl"
        );
        assert_eq!(
            classify_query_kind(
                "CREATE PROCEDURE tabularis_fix_test_proc()\n\
                 BEGIN\n\
                   SELECT 1;\n\
                 END; DROP TABLE t"
            ),
            "unknown"
        );
        assert_eq!(
            classify_query_kind(
                "CREATE PROCEDURE tabularis_fix_test_proc()\n\
                 BEGIN\n\
                   SELECT 1;\n\
                 END; DROP TABLE t; END"
            ),
            "unknown"
        );
        assert_eq!(
            classify_query_kind(
                "CREATE PROCEDURE tabularis_fix_test_proc()\n\
                 BEGIN\n\
                   SELECT 1;\n\
                 END;; DROP TABLE t; END"
            ),
            "unknown"
        );
        assert_eq!(classify_query_kind("DROP TABLE t"), "ddl");
        assert_eq!(classify_query_kind("ALTER TABLE t ADD COLUMN x INT"), "ddl");
        assert_eq!(classify_query_kind("TRUNCATE t"), "ddl");
        assert_eq!(classify_query_kind("RENAME TABLE a TO b"), "ddl");
        assert_eq!(classify_query_kind("GRANT SELECT ON t TO user"), "ddl");
        assert_eq!(classify_query_kind("REVOKE SELECT ON t FROM user"), "ddl");
        assert_eq!(classify_query_kind("COMMENT ON TABLE t IS 'x'"), "ddl");
    }

    #[test]
    fn classify_unknown_for_empty_or_garbage() {
        assert_eq!(classify_query_kind(""), "unknown");
        assert_eq!(classify_query_kind("   "), "unknown");
        assert_eq!(classify_query_kind("-- only comment"), "unknown");
        assert_eq!(classify_query_kind("/* just a comment */"), "unknown");
        assert_eq!(classify_query_kind("EXEC sp_helpdb"), "unknown");
        assert_eq!(classify_query_kind("VACUUM"), "unknown");
        assert_eq!(classify_query_kind("BEGIN"), "unknown");
    }

    #[test]
    fn classify_cte_with_select() {
        assert_eq!(
            classify_query_kind("WITH u AS (SELECT 1) SELECT * FROM u"),
            "select"
        );
    }

    #[test]
    fn classify_cte_with_update_is_write() {
        assert_eq!(
            classify_query_kind(
                "WITH x AS (SELECT id FROM o) UPDATE orders SET status = 'x' FROM x"
            ),
            "write"
        );
    }

    #[test]
    fn classify_cte_with_delete_is_write() {
        assert_eq!(
            classify_query_kind("WITH x AS (SELECT 1) DELETE FROM o WHERE id IN x"),
            "write"
        );
    }

    #[test]
    fn classify_cte_with_create_is_ddl() {
        assert_eq!(
            classify_query_kind("WITH t AS (SELECT 1) CREATE TABLE x AS SELECT * FROM t"),
            "ddl"
        );
    }

    // -----------------------------------------------------------------------
    // EXPLAIN. Plain EXPLAIN only plans and is a read, but EXPLAIN ANALYZE
    // (and EXPLAIN (ANALYZE ...)) *executes* the wrapped statement — so a
    // wrapped write/DDL must be gated exactly like the bare statement, or it
    // slips past read-only mode and the write-approval prompt.
    // -----------------------------------------------------------------------

    #[test]
    fn classify_plain_explain_is_select() {
        assert_eq!(classify_query_kind("EXPLAIN SELECT 1"), "select");
        assert_eq!(
            classify_query_kind("EXPLAIN VERBOSE SELECT * FROM t"),
            "select"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN (FORMAT JSON) SELECT 1"),
            "select"
        );
        assert_eq!(classify_query_kind("EXPLAIN QUERY PLAN SELECT 1"), "select");
        // Plain EXPLAIN of a write does not run it — Postgres only plans.
        assert_eq!(classify_query_kind("EXPLAIN DELETE FROM t"), "select");
        // ANALYZE appearing as an identifier, not an option, must not trip it.
        assert_eq!(
            classify_query_kind("EXPLAIN SELECT * FROM analyze_runs"),
            "select"
        );
    }

    #[test]
    fn classify_explain_analyze_write_is_gated_like_the_write() {
        // Legacy bare syntax.
        assert_eq!(
            classify_query_kind("EXPLAIN ANALYZE DELETE FROM t"),
            "write"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN ANALYZE INSERT INTO t VALUES (1)"),
            "write"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN ANALYZE VERBOSE UPDATE t SET x = 1"),
            "write"
        );
        // Parenthesized option list, ANALYZE anywhere inside it.
        assert_eq!(
            classify_query_kind("EXPLAIN (ANALYZE) DELETE FROM t"),
            "write"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN (ANALYZE, BUFFERS) DELETE FROM t"),
            "write"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN (FORMAT JSON, ANALYZE, BUFFERS) UPDATE t SET x = 1"),
            "write"
        );
    }

    #[test]
    fn classify_explain_analyze_ddl_is_ddl() {
        assert_eq!(classify_query_kind("EXPLAIN ANALYZE DROP TABLE t"), "ddl");
        assert_eq!(classify_query_kind("EXPLAIN (ANALYZE) TRUNCATE t"), "ddl");
    }

    #[test]
    fn classify_explain_analyze_select_stays_select() {
        // ANALYZE runs the SELECT, but a SELECT is still a read.
        assert_eq!(classify_query_kind("EXPLAIN ANALYZE SELECT 1"), "select");
        assert_eq!(
            classify_query_kind("EXPLAIN (ANALYZE) SELECT * FROM t"),
            "select"
        );
    }

    #[test]
    fn classify_explain_analyze_cte_write_is_write() {
        assert_eq!(
            classify_query_kind("EXPLAIN ANALYZE WITH x AS (SELECT 1) DELETE FROM o WHERE id IN x"),
            "write"
        );
    }

    #[test]
    fn classify_explain_analyze_unbalanced_options_fails_closed() {
        // An unterminated option list must not be treated as a clean read.
        assert_eq!(
            classify_query_kind("EXPLAIN (ANALYZE DELETE FROM t"),
            "unknown"
        );
    }

    /// PostgreSQL accepts the British spelling `ANALYSE` as the same
    /// executing option, in both the bare and the parenthesized form.
    #[test]
    fn classify_explain_analyse_spelling_is_gated_like_analyze() {
        assert_eq!(
            classify_query_kind("EXPLAIN ANALYSE DELETE FROM t"),
            "write"
        );
        assert_eq!(
            classify_query_kind("explain analyse delete from t"),
            "write"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN ANALYSE VERBOSE UPDATE t SET x = 1"),
            "write"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN (ANALYSE) DELETE FROM t"),
            "write"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN (ANALYSE TRUE, BUFFERS) INSERT INTO t VALUES (1)"),
            "write"
        );
        assert_eq!(classify_query_kind("EXPLAIN ANALYSE DROP TABLE t"), "ddl");
        assert_ne!(
            classify_query_kind("EXPLAIN ANALYSE SELECT pg_terminate_backend(1)"),
            "select"
        );
        assert_ne!(
            classify_query_kind("EXPLAIN (ANALYSE) SELECT lo_export(1, '/tmp/x')"),
            "select"
        );
        assert_eq!(classify_query_kind("EXPLAIN ANALYSE SELECT 1"), "select");
    }

    /// Plan-only options and values that the classifier knows stay reads.
    #[test]
    fn classify_explain_known_plan_only_options_stay_select() {
        for sql in [
            "EXPLAIN (VERBOSE, COSTS OFF, BUFFERS ON, SETTINGS, WAL FALSE) SELECT 1",
            "EXPLAIN (FORMAT YAML, SUMMARY TRUE, TIMING 0, MEMORY, SERIALIZE TEXT) SELECT 1",
            "EXPLAIN (GENERIC_PLAN) SELECT * FROM t WHERE id = $1",
            "EXPLAIN FORMAT=JSON SELECT 1",
            "EXPLAIN FORMAT = TREE SELECT 1",
            "EXPLAIN FORMAT=TRADITIONAL DELETE FROM t",
            "EXPLAIN EXTENDED SELECT 1",
            "EXPLAIN PARTITIONS SELECT 1",
            "EXPLAIN FOR CONNECTION 42",
            "EXPLAIN QUERY PLAN SELECT 1",
        ] {
            assert_eq!(classify_query_kind(sql), "select", "{sql}");
        }
    }

    /// An option the classifier does not recognise fails closed instead of
    /// passing as a plan-only read.
    #[test]
    fn classify_explain_unknown_option_fails_closed() {
        for sql in [
            "EXPLAIN (ANALYS) DELETE FROM t",
            "EXPLAIN (EXECUTE_IT) DELETE FROM t",
            "EXPLAIN ANALYZ DELETE FROM t",
            "EXPLAIN EXECUTE stmt(1)",
            "EXPLAIN some_table",
        ] {
            assert_eq!(classify_query_kind(sql), "unknown", "{sql}");
        }
    }

    // -----------------------------------------------------------------------
    // Parenthesized query expressions. A `(SELECT ...) UNION ALL (SELECT ...)`
    // starts with `(`, so the first keyword would come back empty and fall
    // through to "unknown" — needlessly tripping the read-only / approval
    // gates for a pure read. The leading `(` (and whitespace) must be peeled
    // before reading the first keyword.
    // -----------------------------------------------------------------------

    #[test]
    fn classify_parenthesized_union_all_is_select() {
        assert_eq!(
            classify_query_kind(
                "(SELECT 'a' AS kw, content FROM t WHERE id IN (1, 2) ORDER BY id LIMIT 8) \
                 UNION ALL \
                 (SELECT 'b' AS kw, content FROM t WHERE id IN (3, 4) ORDER BY id LIMIT 8)"
            ),
            "select"
        );
    }

    #[test]
    fn classify_parenthesized_select_with_whitespace_is_select() {
        assert_eq!(classify_query_kind("(  SELECT 1 )"), "select");
        assert_eq!(classify_query_kind("( ( SELECT 1 ) )"), "select");
    }

    #[test]
    fn classify_parenthesized_then_drop_is_unknown() {
        // Peeling the leading `(` must not weaken multi-statement detection:
        // an injected trailing statement still fails closed.
        assert_eq!(
            classify_query_kind("(SELECT 1); DROP TABLE users"),
            "unknown"
        );
    }

    #[test]
    fn classify_empty_or_whitespace_parens_is_unknown() {
        // Peeling all leading `(` and whitespace can leave no keyword at all;
        // the classifier must fail closed rather than guess "select".
        assert_eq!(classify_query_kind("()"), "unknown");
        assert_eq!(classify_query_kind("(   )"), "unknown");
        assert_eq!(classify_query_kind("((()))"), "unknown");
    }

    #[test]
    fn classify_parenthesized_write_or_ddl_is_not_downgraded() {
        // The peel is greedy, but the inner keyword still drives the result:
        // a parenthesized write/DDL must never be downgraded to "select", or
        // the read-only and approval gates would let it through.
        assert_eq!(classify_query_kind("( DROP TABLE t )"), "ddl");
        assert_eq!(classify_query_kind("( DELETE FROM users )"), "write");
    }

    #[test]
    fn classify_parenthesized_cte_with_insert_is_write() {
        // classify_cte scans the whole body, not just the start, so a CTE
        // wrapped in parens whose tail writes is still classified "write".
        assert_eq!(
            classify_query_kind("(WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x)"),
            "write"
        );
    }

    #[test]
    fn classify_handles_leading_comment_then_select() {
        assert_eq!(classify_query_kind("-- audit\nSELECT 1"), "select");
    }

    #[test]
    fn classify_keyword_in_string_literal_not_misread() {
        // The literal mentions DELETE but the query is a SELECT.
        assert_eq!(
            classify_query_kind("SELECT 'DELETE FROM users' AS msg"),
            "select"
        );
    }

    #[test]
    fn classify_keyword_in_quoted_identifier_not_misread() {
        assert_eq!(classify_query_kind("SELECT \"DROP\" FROM t"), "select");
        assert_eq!(classify_query_kind("SELECT `DELETE` FROM t"), "select");
    }

    #[test]
    fn classify_is_case_insensitive() {
        assert_eq!(classify_query_kind("Select 1"), "select");
        assert_eq!(classify_query_kind("update t set a = 1"), "write");
    }

    #[test]
    fn classify_word_boundary_avoids_false_positive() {
        // CREATETABLE shouldn't match CREATE; it's gibberish.
        assert_eq!(
            classify_query_kind("WITH x AS (SELECT createtable FROM y) SELECT * FROM x"),
            "select"
        );
    }

    // -----------------------------------------------------------------------
    // Multi-statement payloads must NOT be tagged as a clean select just
    // because the leading keyword is SELECT. The read-only / approval gates
    // rely on `kind != "select"` to fail closed.
    // -----------------------------------------------------------------------

    #[test]
    fn classify_select_then_drop_is_unknown() {
        assert_eq!(
            classify_query_kind("SELECT 1; DROP TABLE users;"),
            "unknown"
        );
    }

    #[test]
    fn classify_select_then_delete_is_unknown() {
        assert_eq!(
            classify_query_kind("SELECT * FROM t; DELETE FROM t WHERE id = 1"),
            "unknown"
        );
    }

    #[test]
    fn classify_select_then_update_is_unknown() {
        assert_eq!(
            classify_query_kind("SELECT 1;\nUPDATE accounts SET balance = 0"),
            "unknown"
        );
    }

    #[test]
    fn classify_trailing_semicolon_keeps_kind() {
        // A single statement with a trailing `;` is still that kind — the
        // multi-statement gate only fires when content follows the semicolon.
        assert_eq!(classify_query_kind("SELECT 1;"), "select");
        assert_eq!(classify_query_kind("UPDATE t SET x = 1;"), "write");
        assert_eq!(classify_query_kind("DROP TABLE t;  "), "ddl");
    }

    #[test]
    fn classify_semicolon_inside_string_is_single_statement() {
        // Semicolons inside literals are stripped before scanning, so the
        // query is still a clean SELECT.
        assert_eq!(
            classify_query_kind("SELECT ';DROP TABLE users;' FROM dual"),
            "select"
        );
    }

    #[test]
    fn classify_semicolon_inside_comment_is_single_statement() {
        assert_eq!(
            classify_query_kind("SELECT 1 /* ; DROP TABLE u */ FROM dual"),
            "select"
        );
        assert_eq!(
            classify_query_kind("SELECT 1 -- ; DROP TABLE u\nFROM dual"),
            "select"
        );
    }

    #[test]
    fn classify_mysql_backslash_escape_cannot_hide_separator() {
        // MySQL/MariaDB read `'\''` as the one-character string `'`, so the
        // `;` that follows is a real statement separator. Under the SQL-
        // standard reading the `''` would be an escaped quote and the `;`
        // would stay inside the string. We fail closed to the multi-statement
        // interpretation so neither dialect can smuggle a write past the gate.
        assert_eq!(
            classify_query_kind("SELECT '\\''; DROP TABLE users"),
            "unknown"
        );
        assert_eq!(
            classify_query_kind("SELECT '\\'; DELETE FROM accounts"),
            "unknown"
        );
    }

    #[test]
    fn classify_escaped_quote_boundary_is_single_statement() {
        // `''` is a real escaped quote here, so the `;` lives inside the
        // literal and the query stays a clean SELECT under both readings.
        assert_eq!(
            classify_query_kind("SELECT 'it''s; DROP' FROM dual"),
            "select"
        );
    }

    // -----------------------------------------------------------------------
    // Statements that start like a read but write. A leading SELECT or PRAGMA
    // is not enough: these must be gated like the writes they are, or they
    // slip past read-only mode and the write-approval prompt.
    // -----------------------------------------------------------------------

    #[test]
    fn classify_select_into_is_write() {
        assert_eq!(
            classify_query_kind("SELECT 1 AS x INTO mcp_bypass_test"),
            "write"
        );
        assert_eq!(
            classify_query_kind("SELECT * INTO stolen_copy FROM users"),
            "write"
        );
        assert_eq!(
            classify_query_kind("select * into temp t from users"),
            "write"
        );
        assert_eq!(
            classify_query_kind("WITH a AS (SELECT 1) SELECT * INTO t2 FROM a"),
            "write"
        );
        assert_eq!(
            classify_query_kind("(SELECT * INTO t2 FROM users)"),
            "write"
        );
        assert_eq!(
            classify_query_kind("EXPLAIN ANALYZE SELECT * INTO t2 FROM users"),
            "write"
        );
    }

    #[test]
    fn classify_mysql_select_into_file_is_write() {
        assert_eq!(
            classify_query_kind("SELECT * FROM users INTO OUTFILE '/tmp/x'"),
            "write"
        );
        assert_eq!(
            classify_query_kind("SELECT secret FROM users LIMIT 1 INTO DUMPFILE '/tmp/x'"),
            "write"
        );
        assert_eq!(
            classify_query_kind("SELECT COUNT(*) INTO @n FROM users"),
            "write"
        );
    }

    #[test]
    fn classify_locking_reads_are_write() {
        assert_eq!(classify_query_kind("SELECT * FROM t FOR UPDATE"), "write");
        assert_eq!(classify_query_kind("SELECT * FROM t FOR SHARE"), "write");
        assert_eq!(
            classify_query_kind("SELECT * FROM t FOR NO KEY UPDATE"),
            "write"
        );
        assert_eq!(
            classify_query_kind("SELECT * FROM t FOR KEY SHARE"),
            "write"
        );
        assert_eq!(
            classify_query_kind("SELECT * FROM t LOCK IN SHARE MODE"),
            "write"
        );
        // FOR as part of other syntax is not a locking clause.
        assert_eq!(
            classify_query_kind("SELECT SUBSTRING(name FROM 1 FOR 3) FROM t"),
            "select"
        );
    }

    #[test]
    fn classify_side_effect_functions_are_write() {
        let pg = Some(SqlDialect::Postgres);
        assert_eq!(
            classify_query_kind_for_dialect(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity",
                pg
            ),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT setval('users_id_seq', 1)", pg),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT nextval ('users_id_seq')", pg),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT lo_export(16409, '/tmp/x')", pg),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT dblink_exec('dbname=x', 'DROP TABLE t')", pg),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT pg_reload_conf()", pg),
            "write"
        );

        for function in [
            "pg_read_file('/etc/passwd')",
            "pg_read_binary_file('/etc/passwd')",
            "pg_ls_dir('/tmp')",
            "pg_stat_file('/etc/passwd')",
            "load_extension('x')",
            "writefile('/tmp/x', 'x')",
            "load_file('/etc/passwd')",
            "sys_exec('id')",
            "sys_eval('id')",
        ] {
            let query = format!("SELECT {function}");
            assert_eq!(
                classify_query_kind_for_dialect(&query, pg),
                "write",
                "{query}"
            );
        }
    }

    #[test]
    fn classify_side_effect_function_via_quoted_name_is_not_a_read() {
        // Quoting the function name hides it from the bare-name denylist. A
        // read-only transaction does not stop `lo_export` (it writes a file on
        // the host), so this must not be classified as a clean read.
        let pg = Some(SqlDialect::Postgres);
        for q in [
            "SELECT \"lo_export\"(16409, '/tmp/x')",
            "SELECT pg_catalog.\"lo_export\"(16409, '/tmp/x')",
            "SELECT U&\"lo_export\"(16409, '/tmp/x')",
            "SELECT \"pg_terminate_backend\"(pid) FROM pg_stat_activity",
            "SELECT `lo_export`(16409, '/tmp/x')",
        ] {
            assert_ne!(
                classify_query_kind_for_dialect(q, pg),
                "select",
                "query: {q}"
            );
        }
    }

    #[test]
    fn classify_side_effect_function_hidden_by_string_desync_is_not_a_read() {
        // Dollar-quoted and escape-string literals must be skipped whole, or a
        // `'` inside them desynchronises the scanner and masks the call that
        // follows.
        let pg = Some(SqlDialect::Postgres);
        for q in [
            "SELECT $$'$$, lo_export(16409, '/tmp/x')",
            "SELECT $tag$'$tag$, lo_export(16409, '/tmp/x')",
            "SELECT E'\\'', lo_export(16409, '/tmp/x')",
            // In U&'...' a backslash only starts a unicode escape and cannot
            // escape a quote, so the standard reading already ends it right.
            "SELECT U&'\\0041\\\\', lo_export(16409, '/tmp/x')",
            "SELECT U&'d!0061t!+000061' UESCAPE '!', lo_export(16409, '/tmp/x')",
        ] {
            assert_ne!(
                classify_query_kind_for_dialect(q, pg),
                "select",
                "query: {q}"
            );
        }
    }

    #[test]
    fn classify_quoted_non_call_identifiers_stay_select() {
        // A quoted identifier not used as a function call is still a read.
        let pg = Some(SqlDialect::Postgres);
        assert_eq!(
            classify_query_kind_for_dialect("SELECT \"lo_export\" FROM t", pg),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT count(\"x\") FROM t", pg),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT \"a b\", \"c\" FROM t", pg),
            "select"
        );
        // A dollar-quoted / escape-string body with no trailing call is a read
        // on PostgreSQL. Without a dialect the `;` inside `$$…$$` is a real
        // separator for MySQL-like engines, so it fails closed.
        assert_eq!(
            classify_query_kind_for_dialect("SELECT $$hello ; world$$", pg),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT $$hello ; world$$", None),
            "unknown"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT E'line\\n'", pg),
            "select"
        );
    }

    #[test]
    fn classify_side_effect_names_without_a_call_stay_select() {
        let pg = Some(SqlDialect::Postgres);
        // A column or table named like a function is not a call.
        assert_eq!(
            classify_query_kind_for_dialect("SELECT setval FROM t", pg),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT * FROM dblink_log", pg),
            "select"
        );
        // Names inside literals and quoted identifiers are ignored.
        assert_eq!(
            classify_query_kind_for_dialect("SELECT 'setval(1)' AS s", pg),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT \"into\" FROM t", pg),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("SELECT 'a' AS \"for update\"", pg),
            "select"
        );
    }

    #[test]
    fn classify_pragma_assignment_is_write() {
        let sqlite = Some(SqlDialect::Sqlite);
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA user_version = 42", sqlite),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA journal_mode = DELETE", sqlite),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA query_only = 0", sqlite),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA main.user_version=1;", sqlite),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA journal_mode(DELETE)", sqlite),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA optimize", sqlite),
            "write"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA wal_checkpoint(TRUNCATE)", sqlite),
            "write"
        );
    }

    #[test]
    fn classify_pragma_reads_stay_select() {
        let sqlite = Some(SqlDialect::Sqlite);
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA user_version", sqlite),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA journal_mode;", sqlite),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA main.table_info(users)", sqlite),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA foreign_key_list('orders')", sqlite),
            "select"
        );
        assert_eq!(
            classify_query_kind_for_dialect("PRAGMA index_list(t)", sqlite),
            "select"
        );
    }

    // -----------------------------------------------------------------------
    // Session state / compute_or_rotate_session_id
    // -----------------------------------------------------------------------

    #[test]
    fn compute_session_id_first_call_creates_state() {
        let tmp = TempDir::new().unwrap();
        assert!(load_session_state_in(tmp.path()).is_none());
        let id = compute_or_rotate_session_id_in(tmp.path(), 10);
        assert!(!id.is_empty());
        let state = load_session_state_in(tmp.path()).unwrap();
        assert_eq!(state.session_id, id);
    }

    #[test]
    fn compute_session_id_within_gap_keeps_same() {
        let tmp = TempDir::new().unwrap();
        let id1 = compute_or_rotate_session_id_in(tmp.path(), 60);
        let id2 = compute_or_rotate_session_id_in(tmp.path(), 60);
        assert_eq!(id1, id2);
    }

    #[test]
    fn compute_session_id_over_gap_rotates() {
        let tmp = TempDir::new().unwrap();
        // Seed a state with last_activity 1 hour ago.
        let one_hour_ago = (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
        save_session_state_in(
            tmp.path(),
            &SessionState {
                session_id: "old-id".into(),
                last_activity_at: one_hour_ago,
                client_hint: None,
            },
        )
        .unwrap();
        let id = compute_or_rotate_session_id_in(tmp.path(), 10);
        assert_ne!(id, "old-id");
    }

    #[test]
    fn compute_session_id_corrupt_state_starts_fresh() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(tmp.path().join(".mcp_session_state.json"), "not-valid-json").unwrap();
        let id = compute_or_rotate_session_id_in(tmp.path(), 10);
        assert!(!id.is_empty());
    }

    #[test]
    fn set_client_hint_persists_to_state() {
        let tmp = TempDir::new().unwrap();
        compute_or_rotate_session_id_in(tmp.path(), 10);
        set_client_hint_in(tmp.path(), Some("cursor".into()));
        let state = load_session_state_in(tmp.path()).unwrap();
        assert_eq!(state.client_hint.as_deref(), Some("cursor"));
    }

    #[test]
    fn set_client_hint_creates_state_if_missing() {
        let tmp = TempDir::new().unwrap();
        set_client_hint_in(tmp.path(), Some("windsurf".into()));
        let state = load_session_state_in(tmp.path()).unwrap();
        assert_eq!(state.client_hint.as_deref(), Some("windsurf"));
        assert!(!state.session_id.is_empty());
    }

    #[test]
    fn to_local_rfc3339_preserves_the_instant() {
        // The output is the same point in time as the input, regardless of the
        // machine's timezone — so we compare instants, not literal strings.
        let input = "2026-04-24T10:00:00Z";
        let out = to_local_rfc3339(input, None);
        let in_instant = chrono::DateTime::parse_from_rfc3339(input).unwrap();
        let out_instant = chrono::DateTime::parse_from_rfc3339(&out).unwrap();
        assert_eq!(in_instant, out_instant);
    }

    #[test]
    fn to_local_rfc3339_uses_an_explicit_iana_timezone() {
        // Asia/Tokyo is UTC+9 with no DST, so this is fully deterministic
        // regardless of the machine timezone.
        let out = to_local_rfc3339("2026-04-24T10:00:00Z", Some("Asia/Tokyo"));
        assert_eq!(out, "2026-04-24T19:00:00+09:00");
    }

    #[test]
    fn to_local_rfc3339_falls_back_to_local_for_auto_or_unknown_zone() {
        let input = "2026-04-24T10:00:00Z";
        let in_instant = chrono::DateTime::parse_from_rfc3339(input).unwrap();
        for tz in [Some("auto"), Some("Not/AZone"), Some(""), None] {
            let out = to_local_rfc3339(input, tz);
            let out_instant = chrono::DateTime::parse_from_rfc3339(&out).unwrap();
            assert_eq!(
                in_instant, out_instant,
                "tz={:?} should preserve instant",
                tz
            );
        }
    }

    #[test]
    fn to_local_rfc3339_returns_input_when_unparseable() {
        assert_eq!(
            to_local_rfc3339("not-a-date", Some("Asia/Tokyo")),
            "not-a-date"
        );
    }

    // Target database -------------------------------------------------------

    #[test]
    fn event_without_database_omits_the_field() {
        let json = serde_json::to_value(make_event("a", "s1", "run_query", "2026-04-24T10:00:00Z"))
            .unwrap();
        assert!(json.get("database").is_none());
    }

    #[test]
    fn event_round_trips_a_target_database() {
        let tmp = TempDir::new().unwrap();
        append(
            tmp.path(),
            AiActivityEvent {
                database: Some("analytics".to_string()),
                ..make_event("a", "s1", "run_query", "2026-04-24T10:00:00Z")
            },
        );
        let events = read_events_in(tmp.path(), &EventFilter::default()).unwrap();
        assert_eq!(events[0].database.as_deref(), Some("analytics"));
    }

    #[test]
    fn event_written_by_an_older_build_still_parses() {
        let tmp = TempDir::new().unwrap();
        let mut json =
            serde_json::to_value(make_event("old", "s1", "run_query", "2026-04-24T10:00:00Z"))
                .unwrap();
        json.as_object_mut().unwrap().remove("database");
        std::fs::write(tmp.path().join("ai_activity.jsonl"), format!("{}\n", json)).unwrap();
        let events = read_events_in(tmp.path(), &EventFilter::default()).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].database, None);
    }

    // -----------------------------------------------------------------------
    // Undo
    // -----------------------------------------------------------------------

    fn undoable(id: &str) -> AiActivityEvent {
        AiActivityEvent {
            undo: Some(crate::ai_undo::UndoInfo::available()),
            ..make_event(id, "s1", "run_query", "2026-04-24T10:00:00Z")
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_unreadable_archive_keeps_the_undo_of_a_new_entry() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = TempDir::new().unwrap();
        let archive = tmp.path().join("ai_activity.1.jsonl");
        std::fs::write(&archive, "").unwrap();
        std::fs::set_permissions(&archive, std::fs::Permissions::from_mode(0o000)).unwrap();
        let id = crate::ai_activity::new_uuid();
        let recovery = crate::ai_undo::tests::recovery();
        crate::ai_undo::save_in(tmp.path(), &id, &recovery).unwrap();
        append_and_rotate_in(tmp.path(), &undoable(&id), 1).unwrap();
        assert_eq!(crate::ai_undo::blocked_in(tmp.path(), &id), None);
        assert!(tmp.path().join("ai_activity.2.jsonl").exists());
    }

    #[test]
    fn the_undo_fields_are_optional_in_the_log() {
        let without = make_event("a", "s", "run_query", "2026-04-24T10:00:00Z");
        let line = serde_json::to_string(&without).unwrap();
        assert!(!line.contains("undo"), "{line}");

        // A reason this build does not know keeps the entry readable.
        let mut json = serde_json::to_value(&without).unwrap();
        json["undo"] = serde_json::json!({"available": false, "reason": "fromTheFuture"});
        json["undoOf"] = serde_json::json!("b");
        let event: AiActivityEvent = serde_json::from_value(json).unwrap();
        assert_eq!(event.undo.unwrap().reason.as_deref(), Some("fromTheFuture"));
        assert_eq!(event.undo_of.as_deref(), Some("b"));
    }

    #[test]
    fn saved_rows_leave_with_the_entry_that_rotation_drops() {
        use crate::ai_undo::{blocked_in, save_in, tests::recovery, NoUndo};
        let tmp = TempDir::new().unwrap();
        let id = crate::ai_activity::new_uuid();
        save_in(tmp.path(), &id, &recovery()).unwrap();
        append_and_rotate_in(tmp.path(), &undoable(&id), 1).unwrap();
        for i in 0..4 {
            let other = make_event(&format!("e{i}"), "s1", "run_query", "2026-04-24T10:00:00Z");
            append_and_rotate_in(tmp.path(), &other, 1).unwrap();
        }
        assert_eq!(blocked_in(tmp.path(), &id), None);
        let last = make_event("last", "s1", "run_query", "2026-04-24T10:00:00Z");
        append_and_rotate_in(tmp.path(), &last, 1).unwrap();
        assert_eq!(blocked_in(tmp.path(), &id), Some(NoUndo::Expired));
    }

    #[test]
    fn clearing_the_log_removes_the_saved_rows() {
        let tmp = TempDir::new().unwrap();
        let id = crate::ai_activity::new_uuid();
        crate::ai_undo::save_in(tmp.path(), &id, &crate::ai_undo::tests::recovery()).unwrap();
        append(tmp.path(), undoable(&id));
        clear_in(tmp.path()).unwrap();
        assert!(!tmp.path().join(crate::ai_undo::UNDO_DIR).exists());
        assert!(read_events_in(tmp.path(), &EventFilter::default())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn an_entry_shows_the_state_of_its_saved_rows() {
        use crate::ai_undo::{claim_in, finish_in, refresh_in, save_in, tests::recovery};
        let tmp = TempDir::new().unwrap();
        let id = crate::ai_activity::new_uuid();
        let state = || {
            let mut events = vec![undoable(&id)];
            refresh_in(tmp.path(), &mut events);
            let undo = events.remove(0).undo.unwrap();
            (undo.available, undo.reason)
        };
        assert_eq!(state(), (false, Some("expired".to_string())));
        save_in(tmp.path(), &id, &recovery()).unwrap();
        assert_eq!(state(), (true, None));
        claim_in(tmp.path(), &id).unwrap();
        assert_eq!(state(), (false, Some("undoInterrupted".to_string())));
        finish_in(tmp.path(), &id).unwrap();
        assert_eq!(state(), (false, Some("undone".to_string())));
    }

    #[cfg(unix)]
    #[test]
    fn log_and_session_files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = TempDir::new().unwrap();
        let file = |name: &str| tmp.path().join(name);
        let mode = |name: &str| std::fs::metadata(file(name)).unwrap().permissions().mode() & 0o777;
        let loosen = |name: &str| {
            std::fs::set_permissions(file(name), std::fs::Permissions::from_mode(0o644)).unwrap()
        };
        let event = |id: &str| make_event(id, "s1", "run_query", "2026-04-24T10:00:00Z");

        append_event_in(tmp.path(), &event("a")).unwrap();
        assert_eq!(mode("ai_activity.jsonl"), 0o600);

        // A log of an older version is tightened by the next entry, and its
        // archives by the next rotation.
        loosen("ai_activity.jsonl");
        append_event_in(tmp.path(), &event("b")).unwrap();
        assert_eq!(mode("ai_activity.jsonl"), 0o600);
        loosen("ai_activity.jsonl");
        assert!(rotate_if_needed_in(tmp.path(), 2).unwrap());
        assert_eq!(mode("ai_activity.1.jsonl"), 0o600);
        loosen("ai_activity.1.jsonl");
        append_event_in(tmp.path(), &event("c")).unwrap();
        assert!(rotate_if_needed_in(tmp.path(), 1).unwrap());
        assert_eq!(mode("ai_activity.2.jsonl"), 0o600);

        let events = read_events_in(tmp.path(), &EventFilter::default()).unwrap();
        assert_eq!(events.len(), 3);

        compute_or_rotate_session_id_in(tmp.path(), 10);
        assert_eq!(mode(".mcp_session_state.json"), 0o600);
    }
}
