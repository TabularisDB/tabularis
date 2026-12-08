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

async fn run_in_tab(runtime: &RuntimeContext, tab: &str, sql: &str) -> Result<QueryResult, String> {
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
        Some(tab.to_string()),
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

    let run = execute_query(
        &runtime,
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
        None,
    );
    let cancel = async {
        tokio::time::sleep(Duration::from_millis(200)).await;
        cancel_registered_queries(&cancellation, None, "conn-1", None).unwrap();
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

/// Live PostgreSQL, set up like the driver's own `live_pg_` tests:
///
///   docker run -d -e POSTGRES_PASSWORD=postgres -p 55432:5432 postgres:16
///   TABULARIS_TEST_PG=1 cargo test --lib -- --ignored live_pg_
///
/// `TABULARIS_TEST_PG_{HOST,PORT,USER,PASSWORD,DB}` override the defaults.
async fn live_pg_runtime(dir: &std::path::Path) -> Option<(RuntimeContext, Arc<Recorded>)> {
    if std::env::var("TABULARIS_TEST_PG").is_err() {
        eprintln!("skipping: set TABULARIS_TEST_PG=1 to run this test");
        return None;
    }
    let var = |name: &str, default: &str| {
        std::env::var(format!("TABULARIS_TEST_PG_{name}")).unwrap_or_else(|_| default.to_string())
    };
    crate::drivers::registry::register_driver(crate::drivers::postgres::PostgresDriver::new())
        .await;
    let saved = serde_json::json!({
        "groups": [],
        "connections": [{
            "id": "pg-1",
            "name": "scratch",
            "params": {
                "driver": "postgres",
                "host": var("HOST", "localhost"),
                "port": var("PORT", "55432").parse::<u16>().unwrap(),
                "username": var("USER", "postgres"),
                "password": var("PASSWORD", "postgres"),
                "database": var("DB", "postgres")
            }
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
    Some((runtime, events))
}

/// Runs `sql` on the pinned connection of tab `tab`.
async fn pg_run(runtime: &RuntimeContext, tab: &str, sql: &str) -> Result<QueryResult, String> {
    execute_query(
        runtime,
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "pg-1".to_string(),
        sql.to_string(),
        None,
        None,
        None,
        Some(tab.to_string()),
        None,
    )
    .await
}

/// Whether `table` exists as seen from a tab that is not in the transaction,
/// which is what a refreshing Explorer would see.
async fn pg_visible_to_others(runtime: &RuntimeContext, table: &str) -> bool {
    let result = pg_run(
        runtime,
        "observer",
        &format!("SELECT to_regclass('public.{table}') IS NOT NULL"),
    )
    .await
    .unwrap();
    result.rows[0][0] == serde_json::json!(true)
}

#[tokio::test]
#[ignore]
async fn live_pg_schema_changed_waits_for_commit_or_rollback() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, events)) = live_pg_runtime(dir.path()).await else {
        return;
    };
    let tab = "tab-commit-rollback";
    let count = || events.schema_changes().len();
    for table in [
        "tabularis_1787_auto",
        "tabularis_1787_commit",
        "tabularis_1787_rollback",
        "tabularis_1787_failed",
        "tabularis_1787_tab_a",
    ] {
        pg_run(
            &runtime,
            "cleanup",
            &format!("DROP TABLE IF EXISTS {table}"),
        )
        .await
        .unwrap();
    }
    let baseline = count();

    // DDL outside a transaction is announced at once, and already visible.
    pg_run(&runtime, tab, "CREATE TABLE tabularis_1787_auto (id int)")
        .await
        .unwrap();
    assert_eq!(count(), baseline + 1, "autocommit DDL announces at once");
    assert!(pg_visible_to_others(&runtime, "tabularis_1787_auto").await);

    // COMMIT: held while the transaction is open, announced once it ends.
    pg_run(&runtime, tab, "BEGIN").await.unwrap();
    pg_run(&runtime, tab, "CREATE TABLE tabularis_1787_commit (id int)")
        .await
        .unwrap();
    assert_eq!(count(), baseline + 1, "held while the transaction is open");
    assert!(
        !pg_visible_to_others(&runtime, "tabularis_1787_commit").await,
        "other connections cannot see it yet, so a refresh now would miss it"
    );
    pg_run(&runtime, tab, "COMMIT").await.unwrap();
    assert_eq!(count(), baseline + 2, "announced once the transaction ends");
    assert!(
        pg_visible_to_others(&runtime, "tabularis_1787_commit").await,
        "a refresh at this moment sees the table"
    );

    // ROLLBACK: announced as well, and the table really is gone.
    pg_run(&runtime, tab, "BEGIN").await.unwrap();
    pg_run(
        &runtime,
        tab,
        "CREATE TABLE tabularis_1787_rollback (id int)",
    )
    .await
    .unwrap();
    assert_eq!(count(), baseline + 2, "held again");
    pg_run(&runtime, tab, "ROLLBACK").await.unwrap();
    assert_eq!(count(), baseline + 3, "announced after the rollback");
    assert!(
        !pg_visible_to_others(&runtime, "tabularis_1787_rollback").await,
        "the refresh reads a catalogue without the table, so no ghost row stays"
    );

    // A transaction with no DDL announces nothing.
    pg_run(&runtime, tab, "BEGIN").await.unwrap();
    pg_run(&runtime, tab, "SELECT 1").await.unwrap();
    pg_run(&runtime, tab, "COMMIT").await.unwrap();
    assert_eq!(count(), baseline + 3, "no DDL, no event");

    // A failed statement does not release the change; the rollback does.
    pg_run(&runtime, tab, "BEGIN").await.unwrap();
    pg_run(&runtime, tab, "CREATE TABLE tabularis_1787_failed (id int)")
        .await
        .unwrap();
    assert!(
        pg_run(&runtime, tab, "SELECT * FROM tabularis_1787_missing")
            .await
            .is_err()
    );
    assert_eq!(
        count(),
        baseline + 3,
        "still held after the failed statement"
    );
    pg_run(&runtime, tab, "ROLLBACK").await.unwrap();
    assert_eq!(count(), baseline + 4);
    assert!(!pg_visible_to_others(&runtime, "tabularis_1787_failed").await);

    // One tab ending its transaction does not release another tab's change.
    pg_run(&runtime, "tab-a", "BEGIN").await.unwrap();
    pg_run(
        &runtime,
        "tab-a",
        "CREATE TABLE tabularis_1787_tab_a (id int)",
    )
    .await
    .unwrap();
    pg_run(&runtime, "tab-b", "BEGIN").await.unwrap();
    pg_run(&runtime, "tab-b", "SELECT 1").await.unwrap();
    pg_run(&runtime, "tab-b", "COMMIT").await.unwrap();
    assert_eq!(count(), baseline + 4, "tab b says nothing about tab a");
    pg_run(&runtime, "tab-a", "COMMIT").await.unwrap();
    assert_eq!(count(), baseline + 5);

    for table in [
        "tabularis_1787_auto",
        "tabularis_1787_commit",
        "tabularis_1787_tab_a",
    ] {
        pg_run(&runtime, "cleanup", &format!("DROP TABLE {table}"))
            .await
            .unwrap();
    }
}

/// Live MySQL, set up like the driver's own integration tests:
///
///   docker run -d -e MYSQL_ROOT_PASSWORD=password -e MYSQL_DATABASE=testdb -p 33060:3306 mysql:8.4
///   TABULARIS_TEST_MYSQL=1 cargo test --lib -- --ignored live_mysql_
///
/// `TABULARIS_TEST_MYSQL_{HOST,PORT,USER,PASSWORD,DB}` override the defaults.
async fn live_mysql_runtime(dir: &std::path::Path) -> Option<(RuntimeContext, Arc<Recorded>)> {
    if std::env::var("TABULARIS_TEST_MYSQL").is_err() {
        eprintln!("skipping: set TABULARIS_TEST_MYSQL=1 to run this test");
        return None;
    }
    let var = |name: &str, default: &str| {
        std::env::var(format!("TABULARIS_TEST_MYSQL_{name}"))
            .unwrap_or_else(|_| default.to_string())
    };
    crate::drivers::registry::register_driver(crate::drivers::mysql::MysqlDriver::new()).await;
    let saved = serde_json::json!({
        "groups": [],
        "connections": [{
            "id": "my-1",
            "name": "scratch",
            "params": {
                "driver": "mysql",
                "host": var("HOST", "127.0.0.1"),
                "port": var("PORT", "33060").parse::<u16>().unwrap(),
                "username": var("USER", "root"),
                "password": var("PASSWORD", "password"),
                "database": var("DB", "testdb")
            }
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
    Some((runtime, events))
}

async fn my_run(runtime: &RuntimeContext, tab: &str, sql: &str) -> Result<QueryResult, String> {
    execute_query(
        runtime,
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "my-1".to_string(),
        sql.to_string(),
        None,
        None,
        None,
        Some(tab.to_string()),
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

/// MySQL does not report transaction state, so DDL is announced at once (it
/// commits implicitly there anyway) and a transaction end announces again.
#[tokio::test]
#[ignore]
async fn live_mysql_schema_changed_follows_ddl_and_transaction_ends() {
    let dir = tempfile::tempdir().unwrap();
    let Some((runtime, events)) = live_mysql_runtime(dir.path()).await else {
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
