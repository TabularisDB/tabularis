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
        None,
        None,
    )
    .await
    .unwrap();

    assert!(results[0].error.is_some(), "the duplicate CREATE fails");
    assert_eq!(events.schema_changes().len(), after_create);
}
