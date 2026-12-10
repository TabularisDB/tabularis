use super::*;
use crate::commands::{register_abort_handle, unregister_abort_handle, QueryCancellationState};
use std::time::Duration;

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

    let runtime = RuntimeContext::system();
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

    let tx_runtime = runtime.clone();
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
            None,
            Some("gen-req-1".to_string()),
        )
        .await
    });

    // Wait briefly until batch 1 executes and batch 2 is in flight, then cancel ONLY `gen-req-1`.
    tokio::time::sleep(Duration::from_millis(80)).await;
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
                Ok((driver, params))
            },
        )
        .await
    });

    started_rx.await.unwrap();
    cancel_transactional_batch(&state, Some(session_id), "conn-pre", Some("req-pre"))
        .expect("signal must already be registered while resolving driver");

    let result = handle.await.unwrap().unwrap();
    assert!(result.cancelled);
    assert_eq!(result.completed_batches, 0);
    assert_eq!(result.total_batches, 2);
    assert!(result.rollback_error.is_none());
    assert!(!invoked.load(std::sync::atomic::Ordering::SeqCst));
}
