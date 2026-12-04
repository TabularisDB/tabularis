use super::*;
use crate::commands::{register_abort_handle, QueryCancellationState};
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
    super::super::query_sessions::report(&runtime, opened, Some(true), nothing);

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
    report_held_state(&runtime, driver.as_ref(), held, nothing).await;

    assert!(
        super::super::query_sessions::open_transactions(owner, "db").is_empty(),
        "the driver said no transaction is left"
    );
    super::super::query_sessions::release(&runtime, owner, "db", "tab")
        .await
        .unwrap();
}
