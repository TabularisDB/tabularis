use super::*;
use crate::commands::{register_abort_handle, QueryCancellationState};
use std::time::Duration;

#[test]
fn server_time_uses_the_declared_sqlite_dialect_for_plugins() {
    use crate::drivers::driver_trait::SqlDialect;

    let mut capabilities = DriverCapabilities {
        sql_dialect: Some(SqlDialect::Sqlite),
        ..Default::default()
    };
    assert_eq!(
        server_now_sql(&capabilities),
        "SELECT datetime('now', 'localtime')"
    );
    for dialect in [Some(SqlDialect::Mysql), Some(SqlDialect::Postgres), None] {
        capabilities.sql_dialect = dialect;
        assert_eq!(server_now_sql(&capabilities), "SELECT NOW()");
    }
}

#[test]
fn oracle_editor_preserves_plsql_terminators() {
    use crate::drivers::driver_trait::SqlDialect;
    use crate::drivers::sql_syntax::SqlSyntaxDescriptor;

    let oracle = DriverCapabilities {
        sql_syntax: Some(SqlSyntaxDescriptor {
            extends: Some(SqlDialect::Oracle),
            ..Default::default()
        }),
        ..Default::default()
    };
    for query in [
        "/* header */ CREATE OR REPLACE\n package p AS PROCEDURE f; END p;",
        "-- header\ncreate noneditionable package body p as procedure f as begin null; end; end;",
        "<<outer_block>> DECLARE n NUMBER; BEGIN n := 1; END outer_block;",
        "CREATE TYPE BODY t AS MEMBER PROCEDURE f AS BEGIN NULL; END; END;",
        "CREATE OR REPLACE TRIGGER t BEFORE INSERT ON p BEGIN NULL; END;",
    ] {
        assert_eq!(sanitize_execution_query(query, &oracle), query);
    }

    for query in [
        "SELECT q'[BEGIN; END;]' FROM dual;",
        "CREATE TABLE t (x NUMBER);",
        "WITH function AS (SELECT 1 FROM dual) SELECT * FROM function;",
        "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f() FROM dual;",
    ] {
        assert_eq!(
            sanitize_execution_query(query, &oracle),
            query.trim_end_matches(';')
        );
    }
    assert_eq!(
        sanitize_execution_query("BEGIN NULL; END;", &DriverCapabilities::default()),
        "BEGIN NULL; END"
    );
    assert_eq!(
        sanitize_execution_query("BEGIN NULL; END; -- note", &oracle),
        "BEGIN NULL; END; -- note"
    );
    for (input, expected) in [
        ("SELECT 1 FROM dual; -- note", "SELECT 1 FROM dual -- note"),
        (
            "SELECT q'[;]' FROM dual; /* ; */",
            "SELECT q'[;]' FROM dual /* ; */",
        ),
        (
            "SELECT ';' FROM dual -- note;",
            "SELECT ';' FROM dual -- note;",
        ),
    ] {
        assert_eq!(sanitize_execution_query(input, &oracle), expected);
    }
    assert_eq!(
        sanitize_execution_query(
            "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END;\nSELECT f() FROM dual; -- note;",
            &oracle
        ),
        "WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END;\nSELECT f() FROM dual -- note;"
    );
}

#[tokio::test]
async fn sandbox_query_rejects_incomplete_results() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let params = crate::models::ConnectionParams {
        driver: "sqlite".into(),
        database: crate::models::DatabaseSelection::Single(file.path().to_string_lossy().into()),
        ..Default::default()
    };
    let driver = crate::drivers::sqlite::SqliteDriver::new();
    let result = execute_bounded_plugin_query(&driver, &params, "SELECT 42", None)
        .await
        .unwrap();
    assert_eq!(result.rows.len(), 1);
    let boundary = format!(
        "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < {}) SELECT x FROM n",
        WEB_MAX_ROWS_PER_PAGE
    );
    let result = execute_bounded_plugin_query(&driver, &params, &boundary, None)
        .await
        .unwrap();
    assert_eq!(result.rows.len(), WEB_MAX_ROWS_PER_PAGE as usize);
    let query = format!(
        "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x <= {}) SELECT x FROM n",
        WEB_MAX_ROWS_PER_PAGE
    );
    let error = execute_bounded_plugin_query(&driver, &params, &query, None)
        .await
        .unwrap_err();
    assert!(error.contains("narrow the query or add a LIMIT"));
}

async fn sleeper() -> tokio::task::JoinHandle<()> {
    tokio::spawn(async { tokio::time::sleep(Duration::from_secs(10)).await })
}

#[test]
fn web_policy_caps_rows_and_rejects_oversized_payloads() {
    assert_eq!(
        response_limit(QueryResponsePolicy::WebBounded, None),
        Some(WEB_MAX_ROWS_PER_PAGE)
    );
    assert_eq!(
        response_limit(
            QueryResponsePolicy::WebBounded,
            Some(WEB_MAX_ROWS_PER_PAGE + 1)
        ),
        Some(WEB_MAX_ROWS_PER_PAGE)
    );
    assert_eq!(response_limit(QueryResponsePolicy::Unbounded, None), None);

    let oversized = "x".repeat(WEB_MAX_RESPONSE_BYTES);
    let error = enforce_response_size(QueryResponsePolicy::WebBounded, &oversized).unwrap_err();
    assert!(error.contains("use pagination"));
    assert!(enforce_response_size(QueryResponsePolicy::Unbounded, &oversized).is_ok());
}

#[test]
fn sanitizes_editor_quotes_and_trailing_semicolons() {
    assert_eq!(
        sanitize_user_query("  SELECT ‘value’, “column”;;;  "),
        "SELECT 'value', \"column\""
    );
}

#[tokio::test]
async fn dropping_a_query_registration_aborts_and_unregisters_the_task() {
    let state = QueryCancellationState::default();
    let task = sleeper().await;
    let handle = Arc::new(task.abort_handle());
    let registration = QueryTaskRegistration::new(&state, "query-slot".to_string(), handle);
    assert!(state.handles.lock().unwrap().contains_key("query-slot"));

    drop(registration);

    assert!(task.await.unwrap_err().is_cancelled());
    assert!(!state.handles.lock().unwrap().contains_key("query-slot"));
}

#[tokio::test]
async fn session_cleanup_aborts_only_queries_owned_by_that_browser_session() {
    let state = QueryCancellationState::default();
    let owner = Uuid::new_v4();
    let other = Uuid::new_v4();
    let owner_task = sleeper().await;
    let other_task = sleeper().await;
    let owner_slot = cancellation_slot(
        QueryRequestScope {
            session_id: Some(owner),
            request_id: Some("request-owner"),
        },
        "connection-1",
    );
    let other_slot = cancellation_slot(
        QueryRequestScope {
            session_id: Some(other),
            request_id: Some("request-other"),
        },
        "connection-1",
    );
    register_abort_handle(
        &state.handles,
        owner_slot,
        Arc::new(owner_task.abort_handle()),
    );
    register_abort_handle(
        &state.handles,
        other_slot.clone(),
        Arc::new(other_task.abort_handle()),
    );

    cancel_session_queries(&state, owner);

    assert!(owner_task.await.unwrap_err().is_cancelled());
    assert!(!other_task.is_finished());
    assert!(state.handles.lock().unwrap().contains_key(&other_slot));
    other_task.abort();
}

#[tokio::test]
async fn cancellation_slots_are_isolated_by_session_and_request() {
    let state = QueryCancellationState::default();
    let session_a = Uuid::new_v4();
    let session_b = Uuid::new_v4();
    let task_a = sleeper().await;
    let task_b = sleeper().await;
    let slot_a = cancellation_slot(
        QueryRequestScope {
            session_id: Some(session_a),
            request_id: Some("request-a"),
        },
        "connection-1",
    );
    let slot_b = cancellation_slot(
        QueryRequestScope {
            session_id: Some(session_b),
            request_id: Some("request-b"),
        },
        "connection-1",
    );
    register_abort_handle(
        &state.handles,
        slot_a.clone(),
        Arc::new(task_a.abort_handle()),
    );
    register_abort_handle(
        &state.handles,
        slot_b.clone(),
        Arc::new(task_b.abort_handle()),
    );

    assert_eq!(
        cancellation_slots_for_cancel(&state, Some(session_a), "connection-1", Some("request-a")),
        vec![slot_a]
    );
    cancel_registered_queries(&state, Some(session_a), "connection-1", Some("request-a")).unwrap();

    assert!(task_a.await.unwrap_err().is_cancelled());
    assert!(!task_b.is_finished());
    assert!(state.handles.lock().unwrap().contains_key(&slot_b));
    task_b.abort();
    let _ = task_b.await;
}

#[tokio::test]
async fn an_unflagged_write_joining_a_manual_commit_transaction_counts_as_pending() {
    let root = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    let driver: Arc<dyn DatabaseDriver> =
        Arc::new(crate::plugins::driver::test_manual_commit_driver(|_| {
            Ok(serde_json::json!({"in_transaction": false}))
        }));
    let owner = Some(Uuid::new_v4());
    let params = crate::models::ConnectionParams::default();
    let opened =
        super::super::query_sessions::register(owner, "db", "tab", driver.clone(), true).unwrap();
    let nothing = super::super::query_sessions::PendingChange::default();
    super::super::query_sessions::report(&runtime, opened, Some(true), nothing, Default::default());

    // A request that did not ask for Manual commit, such as an older client.
    let queries = ["UPDATE t SET a = 1".to_string()];
    let run = SessionRun::prepare(driver.as_ref(), &params, &queries, false, true)
        .await
        .unwrap();
    let (session, run) =
        join_tab_session(owner, "db", Some("tab"), &driver, &params, &queries, run)
            .await
            .unwrap();

    assert!(
        run.manual_commit(),
        "it is sent with the Manual commit flag"
    );
    assert_eq!(
        run.pending_change([true]).apply(0, true),
        1,
        "its write waits for a commit"
    );
    drop(session);
    super::super::query_sessions::release(&runtime, owner, "db", "tab")
        .await
        .unwrap();
}

#[tokio::test]
async fn an_abandoned_run_holds_its_session_until_its_task_stops() {
    let driver: Arc<dyn DatabaseDriver> =
        Arc::new(crate::plugins::driver::test_manual_commit_driver(|_| {
            Ok(serde_json::json!({"in_transaction": true}))
        }));
    let owner = Some(Uuid::new_v4());
    let register =
        || super::super::query_sessions::register(owner, "db", "tab", driver.clone(), true);
    let first = register().unwrap();
    let (finish, finished) = tokio::sync::oneshot::channel::<()>();
    let (task, _cancel) = spawn_in_session(Some(first), async move {
        // The driver call is still on its way.
        let _ = finished.await;
    });

    // The request that started it is gone, but the task keeps running.
    drop(task);
    assert_eq!(
        register().err().as_deref(),
        Some(super::super::query_sessions::STATEMENT_RUNNING),
        "a Rollback or a new run could overtake the call still in flight"
    );

    finish.send(()).unwrap();
    let freed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            if let Ok(next) = register() {
                drop(next);
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    })
    .await;
    assert!(freed.is_ok(), "the session is free once the task stopped");
}

#[tokio::test]
async fn a_cancelled_run_reports_the_state_the_driver_holds() {
    let root = tempfile::tempdir().unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            root.path().into(),
            root.path().into(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    // The cancelled statement was a ROLLBACK the driver already ran.
    let driver: Arc<dyn DatabaseDriver> =
        Arc::new(crate::plugins::driver::test_manual_commit_driver(|_| {
            Ok(serde_json::json!({"in_transaction": false}))
        }));
    let owner = Some(Uuid::new_v4());
    let run =
        super::super::query_sessions::register(owner, "db", "tab", driver.clone(), true).unwrap();
    let (task, cancel) = spawn_in_session(Some(run), std::future::pending::<()>());

    cancel.abort();
    let (outcome, held) = split_held(task.await);
    assert!(outcome.unwrap_err().is_cancelled());
    let nothing = super::super::query_sessions::PendingChange::default();
    report_held_state(&runtime, driver.as_ref(), held, nothing, Default::default()).await;

    assert!(
        super::super::query_sessions::open_transactions(owner, "db").is_empty(),
        "the driver said no transaction is left"
    );
    super::super::query_sessions::release(&runtime, owner, "db", "tab")
        .await
        .unwrap();
}

#[tokio::test]
async fn transactional_batch_scoped_cancel_rolls_back_and_second_tab_query_survives() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let params = crate::models::ConnectionParams {
        driver: "sqlite".into(),
        database: crate::models::DatabaseSelection::Single(file.path().to_string_lossy().into()),
        ..Default::default()
    };
    let sqlite: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    sqlite
        .execute_query(
            &params,
            "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)",
            None,
            1,
            None,
        )
        .await
        .unwrap();

    struct BatchProgressEvents {
        first_done: Arc<tokio::sync::Notify>,
    }

    impl crate::runtime::events::RuntimeEvents for BatchProgressEvents {
        fn emit(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
            if event == "transactional-batch-progress"
                && payload.get("completedBatches").and_then(|v| v.as_u64()) >= Some(1)
            {
                self.first_done.notify_one();
            }
            Ok(())
        }

        fn emit_to(&self, _: Uuid, event: &str, payload: serde_json::Value) -> Result<(), String> {
            self.emit(event, payload)
        }
    }

    let runtime = RuntimeContext::system();
    let first_done = Arc::new(tokio::sync::Notify::new());
    let progress_runtime = Arc::new(RuntimeContext::new(
        runtime.paths.clone(),
        Arc::new(BatchProgressEvents {
            first_done: first_done.clone(),
        }),
        runtime.secrets.clone(),
    ));
    let state = Arc::new(QueryCancellationState::default());

    // Simulate a concurrent query from Tab 2 registered on the same connection slot (Desktop)
    // and on a separate request slot (Web), verifying neither is cancelled by the generator cancel.
    let desktop_tab_task = sleeper().await;
    let desktop_tab_handle = Arc::new(desktop_tab_task.abort_handle());
    register_abort_handle(
        &state.handles,
        cancellation_slot(QueryRequestScope::DESKTOP, "conn-1"),
        desktop_tab_handle.clone(),
    );

    // Run a multi-batch transaction where batch 1 inserts rows and batch 2 runs a heavy recursive
    // write, then cancel strictly using the generator's `query_request_id`.
    let slow_insert =
        "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 20000000) \
                       INSERT INTO items (id, label) SELECT x + 100, 'slow' FROM cnt WHERE x = -1";
    let queries = vec![
        "INSERT INTO items (id, label) VALUES (1, 'a'), (2, 'b')".to_string(),
        slow_insert.to_string(),
    ];

    let tx_runtime = progress_runtime;
    let tx_state = state.clone();
    let tx_driver = sqlite.clone();
    let tx_params = params.clone();
    let tx_task = tokio::spawn(async move {
        execute_transactional_batch_with_driver(
            &tx_runtime,
            &tx_state,
            QueryRequestScope::DESKTOP,
            QueryResponsePolicy::Unbounded,
            &tx_driver,
            &tx_params,
            "conn-1",
            queries,
            None,
            Some("batch-sync".to_string()),
            Some("gen-req-1".to_string()),
        )
        .await
    });

    // Wait until batch 1 emits progress before cancelling ONLY `gen-req-1` during batch 2.
    tokio::time::timeout(Duration::from_secs(5), first_done.notified())
        .await
        .expect("batch 1 must complete before cancel");
    cancel_transactional_batch(&state, None, "conn-1", Some("gen-req-1"))
        .expect("generator cancel succeeds");

    let tx_outcome = tx_task.await.unwrap().expect("rollback succeeded cleanly");
    assert!(tx_outcome.cancelled);
    assert_eq!(tx_outcome.rollback_error, None);

    // Second-tab query on the same `connection_id` must NOT have been aborted!
    assert!(!desktop_tab_task.is_finished());

    // Ordinary Desktop editor `cancel_query` (which passes Editor's request id on Desktop)
    // still cancels the editor handle registered under bare `"conn-1"`.
    cancel_query(&state, None, "conn-1", Some("editor-req-1"))
        .expect("desktop editor cancel succeeds");
    assert!(desktop_tab_task.await.unwrap_err().is_cancelled());

    // Run a real SQLite query after cancellation and assert 0 rows were left behind.
    let count = sqlite
        .execute_query(&params, "SELECT COUNT(*) FROM items", None, 1, None)
        .await
        .unwrap();
    assert_eq!(count.rows[0][0], serde_json::json!(0));
}

#[tokio::test]
async fn transactional_batch_rejects_transaction_control_statements() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let params = crate::models::ConnectionParams {
        driver: "sqlite".into(),
        database: crate::models::DatabaseSelection::Single(file.path().to_string_lossy().into()),
        ..Default::default()
    };
    let sqlite: Arc<dyn DatabaseDriver> = Arc::new(crate::drivers::sqlite::SqliteDriver::new());
    let runtime = RuntimeContext::system();
    let state = Arc::new(QueryCancellationState::default());

    for stmt in ["COMMIT", "BEGIN", "ROLLBACK", "START TRANSACTION"] {
        let err = execute_transactional_batch_with_driver(
            &runtime,
            &state,
            QueryRequestScope::DESKTOP,
            QueryResponsePolicy::Unbounded,
            &sqlite,
            &params,
            "conn-sql",
            vec!["INSERT INTO t VALUES (1)".into(), stmt.into()],
            None,
            None,
            Some("req-tx".into()),
        )
        .await
        .unwrap_err();
        assert!(
            err.contains("transaction-control"),
            "expected rejection for {stmt}, got {err}"
        );
    }
}

#[tokio::test]
async fn transactional_batch_gating_rejects_drivers_without_guarantee() {
    let mut manifest = crate::plugins::driver::test_manifest();
    manifest.id = "no-tx".into();
    manifest.capabilities.transactional_batch = false;

    let driver: Arc<dyn DatabaseDriver> = Arc::new(
        crate::plugins::driver::test_driver_with_manifest(manifest, |_req| {
            Err("must not invoke RPC when transactional_batch is false".into())
        }),
    );
    let runtime = RuntimeContext::system();
    let state = QueryCancellationState::default();
    let params = crate::models::ConnectionParams {
        driver: "no-tx".into(),
        ..Default::default()
    };

    let err = execute_transactional_batch_with_driver(
        &runtime,
        &state,
        QueryRequestScope::DESKTOP,
        QueryResponsePolicy::Unbounded,
        &driver,
        &params,
        "conn-no-tx",
        vec!["INSERT INTO t VALUES (1)".into()],
        None,
        None,
        Some("req-1".into()),
    )
    .await
    .unwrap_err();
    assert!(err.contains("does not guarantee"));
}

#[tokio::test]
async fn transactional_batch_cancels_while_resolving_driver() {
    let runtime = Arc::new(RuntimeContext::system());
    let state = Arc::new(QueryCancellationState::default());
    let session_id = Uuid::new_v4();
    let invoked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (started_tx, started_rx) = tokio::sync::oneshot::channel::<()>();
    let (_release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();

    let runtime_task = runtime.clone();
    let state_task = state.clone();
    let invoked_task = invoked.clone();
    let handle = tokio::spawn(async move {
        let mut manifest = crate::plugins::driver::test_manifest();
        manifest.id = "pre-cancel".into();
        manifest.capabilities.transactional_batch = true;
        let driver: Arc<dyn DatabaseDriver> = Arc::new(
            crate::plugins::driver::test_driver_with_manifest(manifest, move |_req| {
                invoked_task.store(true, std::sync::atomic::Ordering::SeqCst);
                Err("driver should never execute after pre-connect cancel".into())
            }),
        );
        let params = crate::models::ConnectionParams {
            driver: "pre-cancel".into(),
            ..Default::default()
        };
        let scope = QueryRequestScope {
            session_id: Some(session_id),
            request_id: Some("req-pre"),
        };
        execute_transactional_batch_with_resolver(
            &runtime_task,
            &state_task,
            scope,
            QueryResponsePolicy::Unbounded,
            "conn-pre",
            vec![
                "INSERT INTO t VALUES (1);".into(),
                "  ".into(),
                "INSERT INTO t VALUES (2)".into(),
            ],
            None,
            None,
            Some("req-pre".into()),
            async move {
                let _ = started_tx.send(());
                let _ = release_rx.await;
                Ok((driver, params, None))
            },
        )
        .await
    });

    started_rx.await.unwrap();
    cancel_transactional_batch(&state, Some(session_id), "conn-pre", Some("req-pre"))
        .expect("signal must already be registered while resolving driver");

    let result = tokio::time::timeout(Duration::from_secs(5), handle)
        .await
        .expect("pre-cancel batch must resolve promptly")
        .unwrap()
        .unwrap();
    assert!(result.cancelled);
    assert_eq!(result.completed_batches, 0);
    assert_eq!(result.total_batches, 2);
    assert!(result.rollback_error.is_none());
    assert!(!invoked.load(std::sync::atomic::Ordering::SeqCst));
}

#[test]
fn prepare_transactional_queries_normalizes_and_validates_inputs() {
    let prepared = prepare_transactional_queries(&[
        "  INSERT INTO t VALUES (1);  ".into(),
        "   ; ".into(),
        "\nUPDATE t SET a = 2;;\n".into(),
        "".into(),
    ])
    .unwrap();
    assert_eq!(
        prepared,
        vec![
            "INSERT INTO t VALUES (1)".to_string(),
            "UPDATE t SET a = 2".to_string(),
        ]
    );
    assert!(prepare_transactional_queries(&[]).unwrap().is_empty());

    for bad in ["BEGIN;", "START TRANSACTION", "commit", "  ROLLBACK; "] {
        let err = prepare_transactional_queries(&["INSERT INTO t VALUES (1)".into(), bad.into()])
            .unwrap_err();
        assert!(err.contains("transaction-control"), "unexpected: {err}");
    }
}

#[test]
fn cancel_session_queries_cancels_transactional_signals_for_that_session_only() {
    let state = QueryCancellationState::default();
    let session_a = Uuid::new_v4();
    let session_b = Uuid::new_v4();
    let sig_a = Arc::new(TransactionalCancelSignal::new());
    let sig_b = Arc::new(TransactionalCancelSignal::new());
    let slot_a = scoped_cancellation_slot(Some(session_a), "conn-1", Some("req-a"));
    let slot_b = scoped_cancellation_slot(Some(session_b), "conn-1", Some("req-b"));
    crate::commands::register_scoped_signal(&state.scoped_signals, slot_a, sig_a.clone());
    crate::commands::register_scoped_signal(&state.scoped_signals, slot_b, sig_b.clone());

    cancel_session_queries(&state, session_a);
    assert!(sig_a.is_cancelled());
    assert!(!sig_b.is_cancelled());
}

#[test]
fn cancel_transactional_batch_on_web_cancels_without_query_request_id() {
    let state = QueryCancellationState::default();
    let session_id = Uuid::new_v4();
    let scope = QueryRequestScope {
        session_id: Some(session_id),
        request_id: Some("env-req-1"),
    };
    let (_sig, _reg) = register_transactional_cancel_signal(&state, scope, "conn-web", None);
    cancel_transactional_batch(&state, Some(session_id), "conn-web", None)
        .expect("web batch without explicit queryRequestId should still cancel");
    assert!(_sig.is_cancelled());
}

#[test]
fn cancel_transactional_batch_with_explicit_request_id_does_not_fallback_to_bare_connection() {
    let state = QueryCancellationState::default();
    let bare_sig = Arc::new(TransactionalCancelSignal::new());
    crate::commands::register_scoped_signal(
        &state.scoped_signals,
        "conn-desktop".to_string(),
        bare_sig.clone(),
    );

    let err = cancel_transactional_batch(&state, None, "conn-desktop", Some("stale-req"))
        .expect_err("explicit requestId must not fall back to bare connection slot");
    assert!(err.contains("No running transactional batch found"));
    assert!(!bare_sig.is_cancelled());

    // Ordinary editor query cancellation still keeps legacy bare-key fallback on desktop.
    assert_eq!(
        cancellation_slots_for_cancel(&state, None, "conn-desktop", Some("legacy-req")),
        vec!["conn-desktop".to_string()]
    );
}

/// Records every event the host raises, scoped or broadcast.
#[derive(Default)]
struct Recorded(std::sync::Mutex<Vec<(String, serde_json::Value)>>);

impl crate::runtime::events::RuntimeEvents for Recorded {
    fn emit(&self, event: &str, payload: serde_json::Value) -> Result<(), String> {
        self.0.lock().unwrap().push((event.to_string(), payload));
        Ok(())
    }

    fn emit_to(&self, _: Uuid, event: &str, payload: serde_json::Value) -> Result<(), String> {
        self.emit(event, payload)
    }
}

impl Recorded {
    fn schema_changes(&self) -> Vec<serde_json::Value> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|(event, _)| event == "schema-changed")
            .map(|(_, payload)| payload.clone())
            .collect()
    }
}

/// A runtime with one saved SQLite connection named `conn-1` over a scratch file.
async fn sqlite_runtime(dir: &std::path::Path) -> (RuntimeContext, Arc<Recorded>) {
    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let database = dir.join("scratch.db");
    std::fs::File::create(&database).unwrap();
    let saved = serde_json::json!({
        "groups": [],
        "connections": [{
            "id": "conn-1",
            "name": "scratch",
            "params": {"driver": "sqlite", "database": database.to_string_lossy()}
        }]
    });
    let paths = crate::runtime::paths::FixedRuntimePaths::new(dir.to_path_buf(), dir.to_path_buf());
    std::fs::write(
        crate::runtime::paths::RuntimePaths::connections_file(&paths),
        saved.to_string(),
    )
    .unwrap();
    let events = Arc::new(Recorded::default());
    let runtime = RuntimeContext::new(
        Arc::new(paths),
        events.clone(),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    (runtime, events)
}

async fn run(runtime: &RuntimeContext, sql: &str) -> Result<QueryResult, String> {
    execute_query(
        runtime,
        &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "conn-1".to_string(),
        sql.to_string(),
        None,
        None,
        None,
        None,
        false,
        None,
    )
    .await
}

#[tokio::test]
async fn a_console_ddl_statement_raises_schema_changed_for_its_connection() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;

    run(&runtime, "CREATE TABLE made_in_console (id INTEGER)")
        .await
        .unwrap();

    assert_eq!(
        events.schema_changes(),
        vec![serde_json::json!({"connectionId": "conn-1"})]
    );
}

#[tokio::test]
async fn reads_and_writes_do_not_raise_schema_changed() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;
    run(&runtime, "CREATE TABLE t (id INTEGER)").await.unwrap();
    let after_create = events.schema_changes().len();

    run(&runtime, "INSERT INTO t VALUES (1)").await.unwrap();
    run(&runtime, "SELECT * FROM t").await.unwrap();

    assert_eq!(events.schema_changes().len(), after_create);
}

#[tokio::test]
async fn a_failed_ddl_statement_raises_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;
    run(&runtime, "CREATE TABLE t (id INTEGER)").await.unwrap();
    let after_create = events.schema_changes().len();

    // The table already exists, so this fails and changes nothing.
    assert!(run(&runtime, "CREATE TABLE t (id INTEGER)").await.is_err());

    assert_eq!(events.schema_changes().len(), after_create);
}

#[tokio::test]
async fn a_script_with_ddl_raises_one_event_for_the_batch() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;

    let results = execute_query_batch(
        &runtime,
        &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "conn-1".to_string(),
        vec![
            "CREATE TABLE a (id INTEGER)".to_string(),
            "CREATE TABLE b (id INTEGER)".to_string(),
            "INSERT INTO a VALUES (1)".to_string(),
        ],
        None,
        None,
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .unwrap();

    assert!(results.iter().all(|statement| statement.result.is_some()));
    assert_eq!(events.schema_changes().len(), 1);
}

#[tokio::test]
async fn a_script_whose_ddl_failed_raises_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;
    run(&runtime, "CREATE TABLE a (id INTEGER)").await.unwrap();
    let after_create = events.schema_changes().len();

    let results = execute_query_batch(
        &runtime,
        &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "conn-1".to_string(),
        vec![
            "CREATE TABLE a (id INTEGER)".to_string(),
            "SELECT * FROM a".to_string(),
        ],
        None,
        None,
        None,
        None,
        false,
        None,
        None,
    )
    .await
    .unwrap();

    assert!(results[0].error.is_some(), "the duplicate CREATE fails");
    assert_eq!(events.schema_changes().len(), after_create);
}

/// Runs `sql` for tab `tab` and returns once the pool has taken its connection
/// back.
///
/// SQLite pins nothing to a tab: a `BEGIN` or `SAVEPOINT` lives on whichever
/// pooled connection ran it, and the next statement only lands on the same one
/// if that connection is idle again. sqlx hands a dropped connection back from
/// a spawned task, so a statement that follows at once can find the pool empty
/// and open a second connection that knows nothing of the transaction. That
/// failed these tests ("no such savepoint") whenever the machine was busy. The
/// short sleep lets the runtime run that task first.
async fn run_in_tab(runtime: &RuntimeContext, tab: &str, sql: &str) -> Result<QueryResult, String> {
    let result = run_in_tab_unsettled(runtime, tab, sql).await;
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    result
}

async fn run_in_tab_unsettled(
    runtime: &RuntimeContext,
    tab: &str,
    sql: &str,
) -> Result<QueryResult, String> {
    execute_query(
        runtime,
        &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "conn-1".to_string(),
        sql.to_string(),
        None,
        None,
        None,
        Some(tab.to_string()),
        false,
        None,
    )
    .await
}

/// SQLite reports no transaction state, so its DDL is announced as it runs. A
/// rollback then has to be announced too, or the Explorer keeps the table.
#[tokio::test]
async fn ending_a_transaction_on_a_driver_without_transaction_state_raises_schema_changed() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;
    let tab = "ghost-tab";

    run_in_tab(&runtime, tab, "BEGIN").await.unwrap();
    run_in_tab(&runtime, tab, "CREATE TABLE ghost (id INTEGER)")
        .await
        .unwrap();
    let after_create = events.schema_changes().len();
    assert_eq!(after_create, 1, "the DDL itself is announced at once");

    run_in_tab(&runtime, tab, "ROLLBACK").await.unwrap();
    assert_eq!(
        events.schema_changes().len(),
        after_create + 1,
        "the rollback removed the table, so the Explorer must read the catalogue again"
    );

    run_in_tab(&runtime, tab, "BEGIN").await.unwrap();
    run_in_tab(&runtime, tab, "COMMIT").await.unwrap();
    assert_eq!(events.schema_changes().len(), after_create + 2);
}

#[tokio::test]
async fn a_script_that_rolls_back_its_ddl_raises_schema_changed() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;

    execute_query_batch(
        &runtime,
        &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "conn-1".to_string(),
        vec![
            "BEGIN".to_string(),
            "CREATE TABLE ghost (id INTEGER)".to_string(),
            "ROLLBACK".to_string(),
        ],
        None,
        None,
        None,
        Some("script-tab".to_string()),
        false,
        None,
        None,
    )
    .await
    .unwrap();

    assert_eq!(events.schema_changes().len(), 1, "one event for the batch");
}

#[tokio::test]
async fn rolling_back_to_a_savepoint_undoes_ddl_and_raises_schema_changed() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;
    let tab = "savepoint-tab";
    run_in_tab(&runtime, tab, "BEGIN").await.unwrap();
    run_in_tab(&runtime, tab, "SAVEPOINT sp").await.unwrap();
    run_in_tab(&runtime, tab, "CREATE TABLE ghost (id INTEGER)")
        .await
        .unwrap();
    let after_create = events.schema_changes().len();
    assert_eq!(after_create, 1, "the DDL itself is announced at once");

    run_in_tab(&runtime, tab, "ROLLBACK TO sp").await.unwrap();

    let remaining = run_in_tab(
        &runtime,
        tab,
        "SELECT name FROM sqlite_master WHERE name = 'ghost'",
    )
    .await
    .unwrap();
    assert!(
        remaining.rows.is_empty(),
        "the savepoint rollback dropped the table"
    );
    assert_eq!(
        events.schema_changes().len(),
        after_create + 1,
        "so the Explorer must read the catalogue again"
    );
    run_in_tab(&runtime, tab, "ROLLBACK").await.unwrap();
}

/// Starts a slow `CREATE TABLE … AS`, cancels it while it runs, and returns
/// how many `schema-changed` events the host raised.
async fn schema_changes_after_cancelling_ddl(tab: Option<&str>) -> usize {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events) = sqlite_runtime(dir.path()).await;
    let cancellation = QueryCancellationState::default();
    let slow = "CREATE TABLE big AS WITH RECURSIVE n(x) AS \
                (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < 30000000) SELECT x FROM n";

    let state = std::sync::Arc::new(crate::runtime::state::ApplicationState::default());
    let run = execute_query(
        &runtime,
        &state,
        &cancellation,
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "conn-1".to_string(),
        slow.to_string(),
        None,
        None,
        None,
        tab.map(str::to_string),
        false,
        None,
    );
    let cancel = async {
        // The run resolves its connection before it registers, which takes
        // longer than any fixed delay when the machine is busy. Keep trying
        // until the run is there to be cancelled.
        for _ in 0..200 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if cancel_registered_queries(&cancellation, None, "conn-1", None).is_ok() {
                return;
            }
        }
        panic!("the query never registered, so there was nothing to cancel");
    };
    let (result, ()) = tokio::join!(run, cancel);

    assert_eq!(result.unwrap_err(), "Query cancelled");
    events.schema_changes().len()
}

/// The statement may have reached the database before the task was dropped, so
/// the Explorer reads the catalogue again either way.
#[tokio::test]
async fn a_cancelled_ddl_statement_raises_schema_changed() {
    assert_eq!(schema_changes_after_cancelling_ddl(None).await, 1);
}

#[tokio::test]
async fn a_cancelled_ddl_statement_in_a_tab_raises_schema_changed() {
    assert_eq!(
        schema_changes_after_cancelling_ddl(Some("cancel-tab")).await,
        1
    );
}

/// A PostgreSQL stand-in that reaches the host the way the real driver does,
/// as a plugin that reports the transaction state of the tab's session.
///
/// It follows `BEGIN`, `COMMIT`, `ROLLBACK` and their `AND CHAIN` forms the way
/// PostgreSQL does, so the host is tested against a session that stays inside
/// a transaction after `COMMIT AND CHAIN`. PostgreSQL itself lives in a plugin
/// repository now, so these tests need no server.
mod fake_postgres {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex as StdMutex;

    /// The state a session is left in by `sql`, given the one it was in.
    pub fn after(sql: &str, in_transaction: bool) -> bool {
        let words: Vec<String> = sql
            .split(|c: char| !c.is_ascii_alphabetic())
            .filter(|word| !word.is_empty())
            .map(str::to_ascii_uppercase)
            .collect();
        let has = |word: &str| words.iter().any(|w| w == word);
        match words.first().map(String::as_str) {
            Some("BEGIN" | "START") => true,
            Some("COMMIT" | "END" | "ABORT") => has("CHAIN") && !has("NO"),
            Some("ROLLBACK") if has("TO") => in_transaction,
            Some("ROLLBACK") => has("CHAIN") && !has("NO"),
            _ => in_transaction,
        }
    }

    fn empty_result() -> serde_json::Value {
        serde_json::json!({
            "columns": [],
            "rows": [],
            "affected_rows": 0,
            "truncated": false,
            "pagination": null
        })
    }

    /// Registers the stand-in under `driver_id` and returns a runtime whose
    /// only saved connection, `pg-fake`, uses it.
    /// Holds the registry lock for as long as the stand-in is registered: the
    /// registry is process-wide, and other tests reconcile it against a list.
    pub struct Registered {
        id: String,
        _lock: tokio::sync::MutexGuard<'static, ()>,
    }

    impl Registered {
        pub async fn release(self) {
            crate::drivers::registry::unregister_driver(&self.id).await;
        }
    }

    pub async fn runtime(
        dir: &std::path::Path,
        driver_id: &str,
    ) -> (RuntimeContext, Arc<Recorded>, Registered) {
        let lock = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
        let sessions: Arc<StdMutex<HashMap<String, bool>>> = Arc::default();
        let mut manifest = crate::plugins::driver::test_manifest();
        manifest.id = driver_id.to_string();
        crate::drivers::registry::register_driver(
            crate::plugins::driver::test_driver_with_manifest(manifest, move |request| {
                let session = request.params["session_id"].as_str().map(str::to_string);
                let mut sessions = sessions.lock().unwrap();
                let mut state_of = |sql: &str| -> bool {
                    let Some(id) = session.as_deref() else {
                        return false;
                    };
                    let entry = sessions.entry(id.to_string()).or_insert(false);
                    *entry = after(sql, *entry);
                    *entry
                };
                match request.method.as_str() {
                    "execute_query" => {
                        let sql = request.params["query"].as_str().unwrap_or_default();
                        if sql.contains("no_such_table") {
                            let still_in = session
                                .as_deref()
                                .and_then(|id| sessions.get(id).copied())
                                .unwrap_or(false);
                            return Ok(
                                serde_json::json!({"error": "no such table", "in_transaction": still_in}),
                            );
                        }
                        let in_transaction = state_of(sql);
                        if session.is_none() {
                            return Ok(empty_result());
                        }
                        Ok(serde_json::json!({
                            "result": empty_result(),
                            "in_transaction": in_transaction
                        }))
                    }
                    "execute_query_batch" => {
                        let mut in_transaction = false;
                        let mut results = Vec::new();
                        for sql in request.params["queries"].as_array().into_iter().flatten() {
                            in_transaction = state_of(sql.as_str().unwrap_or_default());
                            results.push(serde_json::json!({
                                "result": empty_result(),
                                "error": null,
                                "execution_time_ms": 0.0
                            }));
                        }
                        Ok(serde_json::json!({
                            "results": results,
                            "in_transaction": in_transaction
                        }))
                    }
                    "get_session_state" => {
                        let in_transaction = session
                            .as_deref()
                            .and_then(|id| sessions.get(id).copied())
                            .unwrap_or(false);
                        Ok(serde_json::json!({"in_transaction": in_transaction}))
                    }
                    _ => Ok(serde_json::Value::Null),
                }
            }),
        )
        .await;
        let saved = serde_json::json!({
            "groups": [],
            "connections": [{
                "id": "pg-fake",
                "name": "scratch",
                "params": {"driver": driver_id, "database": "scratch"}
            }]
        });
        let paths =
            crate::runtime::paths::FixedRuntimePaths::new(dir.to_path_buf(), dir.to_path_buf());
        std::fs::write(
            crate::runtime::paths::RuntimePaths::connections_file(&paths),
            saved.to_string(),
        )
        .unwrap();
        let events = Arc::new(Recorded::default());
        let runtime = RuntimeContext::new(
            Arc::new(paths),
            events.clone(),
            Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
        );
        (
            runtime,
            events,
            Registered {
                id: driver_id.to_string(),
                _lock: lock,
            },
        )
    }

    pub async fn run(
        runtime: &RuntimeContext,
        tab: &str,
        sql: &str,
    ) -> Result<QueryResult, String> {
        execute_query(
            runtime,
            &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
            &QueryCancellationState::default(),
            QueryRequestScope {
                session_id: None,
                request_id: None,
            },
            QueryResponsePolicy::Unbounded,
            "pg-fake".to_string(),
            sql.to_string(),
            None,
            None,
            None,
            Some(tab.to_string()),
            false,
            None,
        )
        .await
    }

    pub async fn script(
        runtime: &RuntimeContext,
        tab: &str,
        statements: &[&str],
    ) -> Vec<crate::models::BatchStatementResult> {
        execute_query_batch(
            runtime,
            &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
            &QueryCancellationState::default(),
            QueryRequestScope {
                session_id: None,
                request_id: None,
            },
            QueryResponsePolicy::Unbounded,
            "pg-fake".to_string(),
            statements.iter().map(|sql| sql.to_string()).collect(),
            None,
            None,
            None,
            Some(tab.to_string()),
            false,
            None,
            None,
        )
        .await
        .unwrap()
    }
}

#[test]
fn the_postgres_stand_in_follows_chained_transactions() {
    use fake_postgres::after;
    assert!(after("BEGIN", false));
    assert!(!after("COMMIT", true));
    assert!(after("COMMIT AND CHAIN", true));
    assert!(!after("COMMIT AND NO CHAIN", true));
    assert!(after("ROLLBACK AND CHAIN", true));
    assert!(!after("ROLLBACK", true));
    assert!(after("ROLLBACK TO sp", true));
    assert!(after("CREATE TABLE t (id int)", true));
    assert!(!after("CREATE TABLE t (id int)", false));
}

#[tokio::test]
async fn postgres_ddl_in_a_transaction_waits_for_commit_or_rollback() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events, registered) =
        fake_postgres::runtime(dir.path(), "fake-pg-boundary").await;
    let run = |tab: &'static str, sql: &'static str| fake_postgres::run(&runtime, tab, sql);
    let count = || events.schema_changes().len();
    let tab = "boundary-tab";

    run(tab, "CREATE TABLE auto (id int)").await.unwrap();
    assert_eq!(count(), 1, "DDL outside a transaction is announced at once");

    run(tab, "BEGIN").await.unwrap();
    run(tab, "CREATE TABLE committed (id int)").await.unwrap();
    assert_eq!(count(), 1, "held while the transaction is open");
    run(tab, "COMMIT").await.unwrap();
    assert_eq!(count(), 2, "announced once the transaction commits");

    run(tab, "BEGIN").await.unwrap();
    run(tab, "CREATE TABLE undone (id int)").await.unwrap();
    assert_eq!(count(), 2, "held again");
    run(tab, "ROLLBACK").await.unwrap();
    assert_eq!(count(), 3, "announced after the rollback too");

    run(tab, "BEGIN").await.unwrap();
    run(tab, "SELECT 1").await.unwrap();
    run(tab, "COMMIT").await.unwrap();
    assert_eq!(
        count(),
        3,
        "a transaction that changed nothing says nothing"
    );

    run(tab, "BEGIN").await.unwrap();
    run(tab, "CREATE TABLE half (id int)").await.unwrap();
    assert!(run(tab, "SELECT * FROM no_such_table").await.is_err());
    assert_eq!(count(), 3, "a failed statement leaves the change held");
    run(tab, "ROLLBACK").await.unwrap();
    assert_eq!(count(), 4);
    registered.release().await;
}

#[tokio::test]
async fn postgres_tabs_hold_their_own_changes() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events, registered) = fake_postgres::runtime(dir.path(), "fake-pg-tabs").await;
    let count = || events.schema_changes().len();

    fake_postgres::run(&runtime, "tab-a", "BEGIN")
        .await
        .unwrap();
    fake_postgres::run(&runtime, "tab-a", "CREATE TABLE a (id int)")
        .await
        .unwrap();
    fake_postgres::run(&runtime, "tab-b", "BEGIN")
        .await
        .unwrap();
    fake_postgres::run(&runtime, "tab-b", "SELECT 1")
        .await
        .unwrap();
    fake_postgres::run(&runtime, "tab-b", "COMMIT")
        .await
        .unwrap();
    assert_eq!(count(), 0, "tab b says nothing about tab a");
    fake_postgres::run(&runtime, "tab-a", "COMMIT")
        .await
        .unwrap();
    assert_eq!(count(), 1);
    registered.release().await;
}

/// `COMMIT AND CHAIN` commits and opens the next transaction in one statement.
/// The session is inside a transaction afterwards, yet the table it committed
/// is already visible to other connections, so the Explorer must be told then
/// and not when the chained transaction finally ends.
#[tokio::test]
async fn postgres_commit_and_chain_announces_before_the_next_transaction_ends() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events, registered) = fake_postgres::runtime(dir.path(), "fake-pg-chain").await;
    let run = |sql: &'static str| fake_postgres::run(&runtime, "chain-tab", sql);
    let count = || events.schema_changes().len();

    run("BEGIN").await.unwrap();
    run("CREATE TABLE first (id int)").await.unwrap();
    assert_eq!(count(), 0, "held while the transaction is open");

    run("COMMIT AND CHAIN").await.unwrap();
    assert_eq!(
        count(),
        1,
        "announced at the commit, although a new transaction is already open"
    );

    // The chained transaction is a transaction like any other: a change made in
    // it is held until it ends.
    run("CREATE TABLE second (id int)").await.unwrap();
    assert_eq!(count(), 1, "held in the chained transaction");
    run("COMMIT").await.unwrap();
    assert_eq!(count(), 2, "announced when the chain ends");
    registered.release().await;
}

#[tokio::test]
async fn postgres_chained_rollback_and_commit_without_chain_announce_too() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events, registered) =
        fake_postgres::runtime(dir.path(), "fake-pg-chain-forms").await;
    let run = |sql: &'static str| fake_postgres::run(&runtime, "forms-tab", sql);
    let count = || events.schema_changes().len();

    run("BEGIN").await.unwrap();
    run("CREATE TABLE undone (id int)").await.unwrap();
    run("ROLLBACK AND CHAIN").await.unwrap();
    assert_eq!(
        count(),
        1,
        "the refresh reads a catalogue without the table"
    );
    run("COMMIT").await.unwrap();
    assert_eq!(count(), 1, "nothing was held in the chained transaction");

    run("BEGIN").await.unwrap();
    run("CREATE TABLE kept (id int)").await.unwrap();
    run("COMMIT AND NO CHAIN").await.unwrap();
    assert_eq!(count(), 2);
    registered.release().await;
}

#[tokio::test]
async fn postgres_savepoint_rollback_does_not_release_the_held_change() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events, registered) =
        fake_postgres::runtime(dir.path(), "fake-pg-savepoint").await;
    let run = |sql: &'static str| fake_postgres::run(&runtime, "savepoint-tab", sql);
    let count = || events.schema_changes().len();

    run("BEGIN").await.unwrap();
    run("SAVEPOINT sp").await.unwrap();
    run("CREATE TABLE inner_table (id int)").await.unwrap();
    run("ROLLBACK TO sp").await.unwrap();
    assert_eq!(
        count(),
        0,
        "the transaction is still open, nothing is visible"
    );
    run("COMMIT").await.unwrap();
    assert_eq!(count(), 1);
    registered.release().await;
}

/// A script can cross the boundary itself: `COMMIT AND CHAIN` splits it into
/// the part that is already visible and the part still held by the chained
/// transaction.
#[tokio::test]
async fn a_postgres_script_with_commit_and_chain_releases_only_what_it_committed() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events, registered) = fake_postgres::runtime(dir.path(), "fake-pg-script").await;
    let count = || events.schema_changes().len();
    let tab = "script-tab";

    fake_postgres::run(&runtime, tab, "BEGIN").await.unwrap();
    let results = fake_postgres::script(
        &runtime,
        tab,
        &[
            "CREATE TABLE script_a (id int)",
            "COMMIT AND CHAIN",
            "CREATE TABLE script_b (id int)",
        ],
    )
    .await;
    assert!(results.iter().all(|statement| statement.error.is_none()));
    assert_eq!(count(), 1, "the committed table is announced");

    fake_postgres::run(&runtime, tab, "COMMIT").await.unwrap();
    assert_eq!(
        count(),
        2,
        "the table made after the boundary follows at its end"
    );
    registered.release().await;
}

#[tokio::test]
async fn a_postgres_script_that_commits_and_begins_again_announces_what_it_committed() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, events, registered) =
        fake_postgres::runtime(dir.path(), "fake-pg-script-begin").await;
    let count = || events.schema_changes().len();
    let tab = "script-begin-tab";

    fake_postgres::run(&runtime, tab, "BEGIN").await.unwrap();
    fake_postgres::script(
        &runtime,
        tab,
        &["CREATE TABLE made (id int)", "COMMIT", "BEGIN"],
    )
    .await;
    assert_eq!(
        count(),
        1,
        "the session is in a transaction again, the table is not held"
    );

    fake_postgres::script(&runtime, tab, &["SELECT 1", "COMMIT"]).await;
    assert_eq!(count(), 1, "nothing else was waiting");
    registered.release().await;
}

/// Live MySQL, set up like the driver's own integration tests:
///
///   docker run -d -e MYSQL_ROOT_PASSWORD=password -e MYSQL_DATABASE=testdb -p 33060:3306 mysql:8.4
///   TABULARIS_TEST_MYSQL=1 cargo test --lib -- --ignored live_mysql_
///
/// `TABULARIS_TEST_MYSQL_{HOST,PORT,USER,PASSWORD,DB}` override the defaults.
///
/// Saves connection `id`, plus `{id}-ro` (read-only), `{id}-1s` (1 s query
/// timeout) and `{id}-chain` (`completion_type` CHAIN). Give each test its
/// own `id`: a pool outlives the runtime that made it.
async fn live_mysql_runtime(
    dir: &std::path::Path,
    id: &str,
) -> Option<(RuntimeContext, Arc<Recorded>)> {
    if std::env::var("TABULARIS_TEST_MYSQL").is_err() {
        eprintln!("skipping: set TABULARIS_TEST_MYSQL=1 to run this test");
        return None;
    }
    let var = |name: &str, default: &str| {
        std::env::var(format!("TABULARIS_TEST_MYSQL_{name}"))
            .unwrap_or_else(|_| default.to_string())
    };
    crate::drivers::registry::register_driver(crate::drivers::mysql::MysqlDriver::new()).await;
    let params = serde_json::json!({
        "driver": "mysql",
        "host": var("HOST", "127.0.0.1"),
        "port": var("PORT", "33060").parse::<u16>().unwrap(),
        "username": var("USER", "root"),
        "password": var("PASSWORD", "password"),
        "database": var("DB", "testdb")
    });
    let mut read_only = params.clone();
    read_only["read_only"] = true.into();
    let mut timed = params.clone();
    timed["query_timeout_secs"] = 1.into();
    let mut chained = params.clone();
    chained["startup_script"] = "SET SESSION completion_type = 'CHAIN'".into();
    let saved = serde_json::json!({
        "groups": [],
        "connections": [
            { "id": id, "name": "scratch", "params": params },
            { "id": format!("{id}-ro"), "name": "scratch (read-only)", "params": read_only },
            { "id": format!("{id}-1s"), "name": "scratch (1 s timeout)", "params": timed },
            { "id": format!("{id}-chain"), "name": "scratch (chained)", "params": chained }
        ]
    });
    let paths = crate::runtime::paths::FixedRuntimePaths::new(dir.to_path_buf(), dir.to_path_buf());
    std::fs::write(
        crate::runtime::paths::RuntimePaths::connections_file(&paths),
        saved.to_string(),
    )
    .unwrap();
    let events = Arc::new(Recorded::default());
    let runtime = RuntimeContext::new(
        Arc::new(paths),
        events.clone(),
        Arc::new(crate::runtime::secrets::KeyringRuntimeSecrets),
    );
    Some((runtime, events))
}

async fn my_run(runtime: &RuntimeContext, tab: &str, sql: &str) -> Result<QueryResult, String> {
    my_run_on(runtime, "my-1", tab, sql).await
}

/// [`my_run`] on `connection`.
async fn my_run_on(
    runtime: &RuntimeContext,
    connection: &str,
    tab: &str,
    sql: &str,
) -> Result<QueryResult, String> {
    my_run_in(runtime, connection, tab, sql, false).await
}

/// [`my_run`] on `connection`, in a Manual commit tab.
async fn my_run_manual(
    runtime: &RuntimeContext,
    connection: &str,
    tab: &str,
    sql: &str,
) -> Result<QueryResult, String> {
    my_run_in(runtime, connection, tab, sql, true).await
}

async fn my_run_in(
    runtime: &RuntimeContext,
    connection: &str,
    tab: &str,
    sql: &str,
    manual_commit: bool,
) -> Result<QueryResult, String> {
    execute_query(
        runtime,
        &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        connection.to_string(),
        sql.to_string(),
        None,
        None,
        None,
        Some(tab.to_string()),
        manual_commit,
        None,
    )
    .await
}

async fn my_visible(runtime: &RuntimeContext, table: &str) -> bool {
    let result = my_run(
        runtime,
        "observer",
        &format!(
            "SELECT COUNT(*) FROM information_schema.tables \
             WHERE table_schema = DATABASE() AND table_name = '{table}'"
        ),
    )
    .await
    .unwrap();
    result.rows[0][0] != serde_json::json!(0) && result.rows[0][0] != serde_json::json!("0")
}

async fn run_read_only(
    runtime: &RuntimeContext,
    connection_id: &str,
    sql: &str,
) -> Result<QueryResult, String> {
    run_single_query(
        runtime,
        &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        connection_id.to_string(),
        sql.to_string(),
        None,
        None,
        None,
        Some("read-only-tab".to_string()),
        false,
        true,
        None,
    )
    .await
}

#[tokio::test]
async fn a_read_only_run_accepts_a_single_read_on_a_writable_connection() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, _) = sqlite_runtime(dir.path()).await;
    run(&runtime, "CREATE TABLE items(id INTEGER)")
        .await
        .unwrap();
    run(&runtime, "INSERT INTO items VALUES (1)").await.unwrap();

    let read = run_read_only(&runtime, "conn-1", "SELECT id FROM items")
        .await
        .unwrap();
    assert_eq!(read.rows.len(), 1);

    for sql in ["DELETE FROM items", "SELECT 1; DELETE FROM items"] {
        let error = run_read_only(&runtime, "conn-1", sql).await.unwrap_err();
        assert!(error.contains("single read"), "{sql}: {error}");
    }
    assert_eq!(
        run(&runtime, "SELECT id FROM items")
            .await
            .unwrap()
            .rows
            .len(),
        1
    );
}

#[tokio::test]
async fn a_read_only_run_leaves_the_transaction_of_its_tab_open() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, _, registered) = fake_postgres::runtime(dir.path(), "pg-fake-read-only").await;
    // The tab that `run_read_only` uses.
    let tab = "read-only-tab";
    fake_postgres::run(&runtime, tab, "BEGIN").await.unwrap();
    fake_postgres::run(&runtime, tab, "DELETE FROM items")
        .await
        .unwrap();
    let open = || super::super::query_sessions::open_transactions(None, "pg-fake");
    let before = open();
    assert_eq!(before.len(), 1);

    run_read_only(&runtime, "pg-fake", "SELECT 1")
        .await
        .unwrap();

    assert_eq!(open(), before, "the changes still wait for their commit");
    fake_postgres::run(&runtime, tab, "ROLLBACK").await.unwrap();
    registered.release().await;
}

/// MySQL does not report transaction state, so DDL is announced at once (it
/// commits implicitly there anyway) and a transaction end announces again.
#[tokio::test]
#[ignore]
async fn live_mysql_schema_changed_follows_ddl_and_transaction_ends() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, events)) = live_mysql_runtime(dir.path(), "my-1").await else {
        return;
    };
    let tab = "tab-mysql";
    let count = || events.schema_changes().len();
    for table in [
        "tabularis_1787_a",
        "tabularis_1787_b",
        "tabularis_1787_rows",
    ] {
        my_run(
            &runtime,
            "cleanup",
            &format!("DROP TABLE IF EXISTS {table}"),
        )
        .await
        .unwrap();
    }
    let baseline = count();

    my_run(&runtime, tab, "CREATE TABLE tabularis_1787_a (id INT)")
        .await
        .unwrap();
    assert_eq!(count(), baseline + 1, "DDL announces at once");
    assert!(my_visible(&runtime, "tabularis_1787_a").await);

    my_run(&runtime, tab, "SELECT 1").await.unwrap();
    assert_eq!(count(), baseline + 1, "a read announces nothing");

    my_run(&runtime, tab, "CREATE TABLE tabularis_1787_rows (id INT)")
        .await
        .unwrap();
    assert_eq!(count(), baseline + 2);
    my_run(&runtime, tab, "INSERT INTO tabularis_1787_rows VALUES (1)")
        .await
        .unwrap();
    assert_eq!(count(), baseline + 2, "a plain write announces nothing");

    // A transaction end announces, because the driver cannot say whether DDL ran in it.
    my_run(&runtime, tab, "COMMIT").await.unwrap();
    assert_eq!(count(), baseline + 3, "COMMIT announces");
    my_run(&runtime, tab, "ROLLBACK").await.unwrap();
    assert_eq!(count(), baseline + 4, "ROLLBACK announces");

    // A failed statement announces nothing.
    let failed = my_run(&runtime, tab, "CREATE TABLE tabularis_1787_a (id INT)").await;
    assert!(failed.is_err(), "the table already exists");
    assert_eq!(count(), baseline + 4, "failed DDL announces nothing");

    my_run(&runtime, tab, "DROP TABLE tabularis_1787_a")
        .await
        .unwrap();
    assert_eq!(count(), baseline + 5, "DROP announces");
    assert!(!my_visible(&runtime, "tabularis_1787_a").await);

    for table in [
        "tabularis_1787_a",
        "tabularis_1787_b",
        "tabularis_1787_rows",
    ] {
        my_run(
            &runtime,
            "cleanup",
            &format!("DROP TABLE IF EXISTS {table}"),
        )
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn count_query_counts_queries_ending_in_a_comment() {
    let dir = tempfile::tempdir().unwrap();
    let (runtime, _) = sqlite_runtime(dir.path()).await;
    run(&runtime, "CREATE TABLE t (id INTEGER)").await.unwrap();
    run(&runtime, "INSERT INTO t VALUES (1), (2), (3)")
        .await
        .unwrap();

    for query in [
        "SELECT * FROM t -- newest first",
        "SELECT * FROM t -- note (a)",
        "SELECT * FROM t /* newest ) */",
        "SELECT * FROM t;",
        "WITH r AS (\n  SELECT * FROM t -- all\n)\nSELECT * FROM r --x",
    ] {
        let count = count_query(
            &runtime,
            None,
            "conn-1".into(),
            query.into(),
            None,
            None,
            None,
        )
        .await
        .unwrap_or_else(|error| panic!("{query:?}: {error}"));
        assert_eq!(count, 3, "{query:?}");
    }
}

/// A failed count is read again only for a plain read whose error may be
/// 1060. A 1064 error quotes the query, so a write that quotes "1060 (42S21)"
/// looks like one and must still never run.
#[tokio::test]
async fn only_a_plain_read_is_counted_by_reading() {
    let driver = crate::drivers::mysql::MysqlDriver::new();
    let params = crate::models::ConnectionParams::default();
    let duplicate = "error returned from database: 1060 (42S21): Duplicate column name 'id'";
    let quoting = |sql: &str| {
        format!(
            "error returned from database: 1064 (42000): You have an error in your SQL \
             syntax; check the manual near '{sql}) count_wrapper' at line 1"
        )
    };
    let read = "SELECT a.id, b.id FROM a JOIN b ON b.a_id = a.id";
    assert!(may_count_by_reading(&driver, &params, read, duplicate).await);
    for sql in [
        "DELETE FROM t WHERE 'x' <> '1060 (42S21)'",
        "CREATE TABLE t2 (id INT) COMMENT '1060 (42S21)'",
        "SELECT * FROM t WHERE '1060 (42S21)' <> '' FOR UPDATE",
        "SELECT 1 INTO @x FROM t WHERE '1060 (42S21)' <> ''",
    ] {
        assert!(
            !may_count_by_reading(&driver, &params, sql, &quoting(sql)).await,
            "{sql}"
        );
    }
    let missing = "error returned from database: 1146 (42S02): Table 'shop.t' doesn't exist";
    assert!(!may_count_by_reading(&driver, &params, read, missing).await);
}

async fn my_count(
    runtime: &RuntimeContext,
    connection: &str,
    query: &str,
    tab: Option<&str>,
) -> Result<u64, String> {
    count_query(
        runtime,
        None,
        connection.into(),
        query.into(),
        None,
        tab.map(String::from),
        None,
    )
    .await
}

async fn my_setup(runtime: &RuntimeContext, connection: &str, statements: &[&str]) {
    for sql in statements {
        my_run_on(runtime, connection, "setup", sql).await.unwrap();
    }
}

/// MySQL rejects `SELECT COUNT(*) FROM (...)` over columns that repeat a name,
/// so those results are counted by reading them once on a pooled connection,
/// on a read-only connection too. A tab with an open transaction keeps the
/// error, and its transaction.
#[tokio::test]
#[ignore]
async fn live_mysql_count_query_counts_results_with_repeated_column_names() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, _)) = live_mysql_runtime(dir.path(), "my-count").await else {
        return;
    };
    let count =
        |query: &'static str, tab: Option<&'static str>| my_count(&runtime, "my-count", query, tab);
    my_setup(
        &runtime,
        "my-count",
        &[
            "DROP TABLE IF EXISTS tabularis_count_a, tabularis_count_b",
            "CREATE TABLE tabularis_count_a (id INT PRIMARY KEY)",
            "CREATE TABLE tabularis_count_b (id INT PRIMARY KEY, a_id INT)",
            "INSERT INTO tabularis_count_a VALUES (1), (2), (3)",
            "INSERT INTO tabularis_count_b VALUES (10, 1), (11, 1), (12, 2), (13, 3)",
        ],
    )
    .await;
    let joined = "SELECT a.id, b.id FROM tabularis_count_a a \
                  JOIN tabularis_count_b b ON b.a_id = a.id";

    for query in [
        joined,
        "SELECT * FROM tabularis_count_a a JOIN tabularis_count_b b ON b.a_id = a.id",
        "SELECT 1, 1 FROM tabularis_count_b",
        "SELECT a.id, b.id FROM tabularis_count_a a JOIN tabularis_count_b b \
         ON b.a_id = a.id -- newest first",
        "SELECT a.id, b.id FROM tabularis_count_a a JOIN tabularis_count_b b ON b.a_id = a.id;",
    ] {
        assert_eq!(count(query, None).await, Ok(4), "{query}");
        assert_eq!(
            my_count(&runtime, "my-count-ro", query, None).await,
            Ok(4),
            "read-only: {query}"
        );
    }

    let tab = "tab-count";
    my_run_manual(
        &runtime,
        "my-count",
        tab,
        "INSERT INTO tabularis_count_b VALUES (14, 3)",
    )
    .await
    .unwrap();
    let error = count(joined, Some(tab)).await.unwrap_err();
    assert!(error.contains("1060"), "{error}");
    let in_tab = "SELECT id FROM tabularis_count_b";
    assert_eq!(count(in_tab, Some(tab)).await, Ok(5));
    my_run_on(&runtime, "my-count", tab, "ROLLBACK")
        .await
        .unwrap();
    assert_eq!(count(joined, Some(tab)).await, Ok(4));

    // Many rows: 4 doubled 15 times. The query's own LIMIT still caps the count.
    let double = "INSERT INTO tabularis_count_b \
                  SELECT id + (SELECT MAX(id) FROM tabularis_count_b x), a_id \
                  FROM tabularis_count_b";
    my_setup(&runtime, "my-count", &[double; 15]).await;
    assert_eq!(count(joined, None).await, Ok(4 << 15));
    for (query, expected) in [
        (
            "SELECT a.id, b.id FROM tabularis_count_a a JOIN tabularis_count_b b \
             ON b.a_id = a.id ORDER BY b.id LIMIT 12000",
            12_000,
        ),
        (
            "SELECT a.id, b.id FROM tabularis_count_a a JOIN tabularis_count_b b \
             ON b.a_id = a.id ORDER BY b.id LIMIT 5 OFFSET 3",
            5,
        ),
    ] {
        assert_eq!(count(query, None).await, Ok(expected), "{query}");
    }

    my_setup(
        &runtime,
        "my-count",
        &["DROP TABLE IF EXISTS tabularis_count_a, tabularis_count_b"],
    )
    .await;
}

/// A failed count is read again only for a plain read that MySQL refused with
/// error 1060, read from the error number: a write that quotes "1060 (42S21)"
/// in its 1064 error never runs. A read past the timeout returns the timeout's
/// error and closes its connection.
#[tokio::test]
#[ignore]
async fn live_mysql_count_query_never_runs_a_write_that_quotes_1060() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, _)) = live_mysql_runtime(dir.path(), "my-count-w").await else {
        return;
    };
    let count =
        |connection: &'static str, query: &'static str| my_count(&runtime, connection, query, None);
    let rows = "SELECT id FROM tabularis_count_w";
    my_setup(
        &runtime,
        "my-count-w",
        &[
            "DROP TABLE IF EXISTS tabularis_count_w",
            "CREATE TABLE tabularis_count_w (id INT PRIMARY KEY)",
            "INSERT INTO tabularis_count_w VALUES (1), (2), (3)",
        ],
    )
    .await;

    let delete = "DELETE FROM tabularis_count_w WHERE 'x' <> '1060 (42S21)'";
    let error = count("my-count-w", delete).await.unwrap_err();
    assert!(error.contains("1064"), "{error}");
    assert_eq!(count("my-count-w", rows).await, Ok(3));

    // A read whose wrapper fails for another reason keeps its own error.
    let broken = "SELECT w.id, v.id FROM tabularis_count_w w, tabularis_count_w v \
                  WHERE '1060 (42S21)' <> '' ORDER BY";
    let error = count("my-count-w", broken).await.unwrap_err();
    assert!(error.contains("1064"), "{error}");

    // 3 rows of two 1 s sleeps: stopped by the 1 s query timeout, which
    // returns its own error. The pool still serves the next count.
    let slow = "SELECT SLEEP(1) s, SLEEP(1) s FROM tabularis_count_w";
    let started = std::time::Instant::now();
    let error = count("my-count-w-1s", slow).await.unwrap_err();
    assert!(error.contains("stopped after 1 s"), "{error}");
    assert!(started.elapsed() < std::time::Duration::from_secs(4));
    assert_eq!(count("my-count-w-1s", rows).await, Ok(3));

    my_setup(
        &runtime,
        "my-count-w",
        &["DROP TABLE IF EXISTS tabularis_count_w"],
    )
    .await;
}

/// The read that counts a result runs read-only, even on a writable
/// connection: a function the query calls must not commit a write that the
/// refused wrapper never ran.
#[tokio::test]
#[ignore]
async fn live_mysql_count_query_never_commits_a_write_made_by_a_function() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, _)) = live_mysql_runtime(dir.path(), "my-count-fn").await else {
        return;
    };
    let count = |query: &'static str| my_count(&runtime, "my-count-fn", query, None);
    my_setup(
        &runtime,
        "my-count-fn",
        &[
            "DROP FUNCTION IF EXISTS tabularis_count_bump",
            "DROP TABLE IF EXISTS tabularis_count_hits",
            "CREATE TABLE tabularis_count_hits (id INT AUTO_INCREMENT PRIMARY KEY)",
            // DETERMINISTIC, so a server with binary logging accepts it.
            "CREATE FUNCTION tabularis_count_bump() RETURNS INT DETERMINISTIC MODIFIES SQL DATA \
             BEGIN INSERT INTO tabularis_count_hits VALUES (NULL); RETURN 1; END",
        ],
    )
    .await;

    // Refused read-only (1792): the count keeps its 1060 error.
    let error = count("SELECT tabularis_count_bump() AS id, 1 AS id")
        .await
        .unwrap_err();
    assert!(error.contains("1060"), "{error}");
    assert_eq!(count("SELECT id FROM tabularis_count_hits").await, Ok(0));

    my_setup(
        &runtime,
        "my-count-fn",
        &[
            "DROP FUNCTION IF EXISTS tabularis_count_bump",
            "DROP TABLE IF EXISTS tabularis_count_hits",
        ],
    )
    .await;
}

/// The read that counts a result ends its read-only transaction without
/// chaining: under `completion_type` CHAIN a plain `ROLLBACK` would hand the
/// pool a connection still in a read-only transaction, refusing the next write.
#[tokio::test]
#[ignore]
async fn live_mysql_count_query_leaves_no_transaction_under_a_chained_completion() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, _)) = live_mysql_runtime(dir.path(), "my-count-ct").await else {
        return;
    };
    let chained = "my-count-ct-chain";
    my_setup(
        &runtime,
        chained,
        &[
            "DROP TABLE IF EXISTS tabularis_count_ct",
            "CREATE TABLE tabularis_count_ct (id INT PRIMARY KEY)",
        ],
    )
    .await;

    let repeated = "SELECT id, id FROM tabularis_count_ct";
    for id in 0..3 {
        assert_eq!(my_count(&runtime, chained, repeated, None).await, Ok(id));
        let insert = format!("INSERT INTO tabularis_count_ct VALUES ({id})");
        my_run_on(&runtime, chained, "setup", &insert)
            .await
            .unwrap();
    }

    my_setup(
        &runtime,
        chained,
        &["DROP TABLE IF EXISTS tabularis_count_ct"],
    )
    .await;
}

/// A count the query timeout stops while the server checks its wrapper, here
/// waiting for a table another session locked, returns the timeout's error.
#[tokio::test]
#[ignore]
async fn live_mysql_count_by_reading_reports_a_timeout_while_checking_its_wrapper() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, _)) = live_mysql_runtime(dir.path(), "my-count-lk").await else {
        return;
    };
    my_setup(
        &runtime,
        "my-count-lk",
        &[
            "DROP TABLE IF EXISTS tabularis_count_lk",
            "CREATE TABLE tabularis_count_lk (id INT PRIMARY KEY)",
        ],
    )
    .await;
    let (_, params, _) = driver_and_params(&runtime, None, "my-count-lk", None)
        .await
        .unwrap();
    let pool = crate::pool_manager::get_mysql_pool(&params).await.unwrap();
    let mut locker = pool.acquire().await.unwrap();
    let lock = |sql: &'static str| sqlx::raw_sql(sql);
    lock("LOCK TABLES tabularis_count_lk WRITE")
        .execute(&mut *locker)
        .await
        .unwrap();

    let (driver, timed, _) = driver_and_params(&runtime, None, "my-count-lk-1s", None)
        .await
        .unwrap();
    let counted = driver
        .count_rows_by_reading(&timed, "SELECT id, id FROM tabularis_count_lk", None)
        .await;
    lock("UNLOCK TABLES").execute(&mut *locker).await.unwrap();
    drop(locker);
    let error = counted.unwrap_err();
    assert!(error.contains("stopped after 1 s"), "{error}");

    my_setup(
        &runtime,
        "my-count-lk",
        &["DROP TABLE IF EXISTS tabularis_count_lk"],
    )
    .await;
}

/// A read-only query ends its transaction without chaining: under
/// `completion_type` CHAIN a plain `ROLLBACK` would hand the pool a connection
/// still in a read-only transaction, refusing the next write.
#[tokio::test]
#[ignore]
async fn live_mysql_read_only_query_leaves_no_transaction_under_a_chained_completion() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, _)) = live_mysql_runtime(dir.path(), "my-ro-ct").await else {
        return;
    };
    let chained = "my-ro-ct-chain";
    my_setup(
        &runtime,
        chained,
        &[
            "DROP TABLE IF EXISTS tabularis_ro_ct",
            "CREATE TABLE tabularis_ro_ct (id INT PRIMARY KEY)",
        ],
    )
    .await;
    let (driver, params, _) = driver_and_params(&runtime, None, chained, None)
        .await
        .unwrap();

    for id in 0..3 {
        driver
            .execute_read_only_query(&params, "SELECT id FROM tabularis_ro_ct", None, 1, None)
            .await
            .unwrap();
        let insert = format!("INSERT INTO tabularis_ro_ct VALUES ({id})");
        my_run_on(&runtime, chained, "setup", &insert)
            .await
            .unwrap();
    }

    my_setup(&runtime, chained, &["DROP TABLE IF EXISTS tabularis_ro_ct"]).await;
}

/// The app gets JSON with an integer JavaScript cannot hold as text, on every
/// path to the results grid. The driver keeps the parsed value, which is what
/// MCP returns.
#[tokio::test]
#[ignore]
async fn live_mysql_json_with_large_integers_is_text_only_for_the_app() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, events)) = live_mysql_runtime(dir.path(), "my-json").await else {
        return;
    };
    const SQL: &str = r#"SELECT CAST('{"id":9007199254740993}' AS JSON), CAST('{"id":1}' AS JSON)"#;
    let for_app = vec![vec![
        serde_json::json!(r#"{"id":9007199254740993}"#),
        serde_json::json!({"id": 1}),
    ]];

    let result = my_run_on(&runtime, "my-json", "tab", SQL).await.unwrap();
    assert_eq!(result.rows, for_app);
    let result = run_read_only(&runtime, "my-json", SQL).await.unwrap();
    assert_eq!(result.rows, for_app);

    for connection in ["my-json", "my-json-ro"] {
        let results = execute_query_batch(
            &runtime,
            &std::sync::Arc::new(crate::runtime::state::ApplicationState::default()),
            &QueryCancellationState::default(),
            QueryRequestScope::DESKTOP,
            QueryResponsePolicy::Unbounded,
            connection.to_string(),
            vec![SQL.to_string()],
            None,
            None,
            None,
            None,
            false,
            Some(connection.to_string()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(results[0].result.as_ref().unwrap().rows, for_app);
        let recorded = events.0.lock().unwrap();
        let (_, progress) = recorded
            .iter()
            .rfind(|(event, _)| event == "batch-statement-complete")
            .expect("the batch reports its statement");
        assert_eq!(progress["batch_id"], connection);
        assert_eq!(
            progress["statement"]["result"]["rows"],
            serde_json::json!(for_app)
        );
    }

    let (driver, params, _admitted) = driver_and_params(&runtime, None, "my-json", None)
        .await
        .unwrap();
    let result = driver
        .execute_read_only_query(&params, SQL, Some(100), 1, None)
        .await
        .unwrap();
    assert_eq!(
        result.rows,
        vec![vec![
            serde_json::json!({"id": 9_007_199_254_740_993_i64}),
            serde_json::json!({"id": 1}),
        ]]
    );
}
