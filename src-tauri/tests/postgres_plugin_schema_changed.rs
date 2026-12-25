//! Opt-in end-to-end coverage of the `schema-changed` event through the real
//! PostgreSQL plugin, against a disposable local PostgreSQL.
//!
//! The event is held while a tab is inside a transaction and released when the
//! transaction ends. `COMMIT AND CHAIN` ends one and opens the next in a single
//! statement, so the session is still in a transaction afterwards, but what it
//! committed is already visible to other connections.
//!
//! Run with:
//! `TABULARIS_TEST_PG_PLUGIN_DIR=<dir holding .tabularium and the plugin binary> \
//!  cargo test --test postgres_plugin_schema_changed -- --ignored --nocapture`
//! Optional: TABULARIS_TEST_PG_HOST (127.0.0.1), _PORT (54320), _USER (postgres),
//! _PASSWORD (password), _DATABASE (testdb). Each run uses UUID-named tables and
//! drops only those.

use std::path::Path;
use std::sync::{Arc, Mutex};
use tabularis_lib::application::queries::{
    execute_query, execute_query_batch, QueryRequestScope, QueryResponsePolicy,
};
use tabularis_lib::commands::QueryCancellationState;
use tabularis_lib::models::{
    ConnectionParams, ConnectionsFile, DatabaseSelection, QueryResult, SavedConnection,
};
use tabularis_lib::runtime::bootstrap::{
    bootstrap_application, install_process_prerequisites, BootstrapOptions,
};
use tabularis_lib::runtime::events::RuntimeEvents;
use tabularis_lib::runtime::paths::FixedRuntimePaths;
use tabularis_lib::runtime::RuntimeContext;

fn env(name: &str, default: &str) -> String {
    std::env::var(format!("TABULARIS_TEST_PG_{name}")).unwrap_or_else(|_| default.to_string())
}

#[derive(Default)]
struct Recorded(Mutex<Vec<String>>);

impl RuntimeEvents for Recorded {
    fn emit(&self, event: &str, _payload: serde_json::Value) -> Result<(), String> {
        self.0.lock().unwrap().push(event.to_string());
        Ok(())
    }
}

impl Recorded {
    fn schema_changes(&self) -> usize {
        self.0
            .lock()
            .unwrap()
            .iter()
            .filter(|event| *event == "schema-changed")
            .count()
    }
}

struct NoSecrets;

impl tabularis_lib::runtime::secrets::RuntimeSecrets for NoSecrets {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
    fn set(&self, _account: &str, _value: &str) -> Result<(), String> {
        Ok(())
    }
    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

fn copy_plugin_into(plugins: &Path) {
    let source = std::env::var("TABULARIS_TEST_PG_PLUGIN_DIR")
        .expect("set TABULARIS_TEST_PG_PLUGIN_DIR to a directory with .tabularium and the binary");
    std::fs::create_dir_all(plugins).unwrap();
    for entry in std::fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() {
            std::fs::copy(entry.path(), plugins.join(entry.file_name())).unwrap();
        }
    }
}

fn pg_params() -> ConnectionParams {
    ConnectionParams {
        driver: "postgresql".to_string(),
        host: Some(env("HOST", "127.0.0.1")),
        port: Some(env("PORT", "54320").parse().unwrap()),
        username: Some(env("USER", "postgres")),
        password: Some(env("PASSWORD", "password")),
        database: DatabaseSelection::Single(env("DATABASE", "testdb")),
        ssl_mode: Some("disable".to_string()),
        ..Default::default()
    }
}

async fn run(runtime: &RuntimeContext, tab: &str, sql: &str) -> Result<QueryResult, String> {
    execute_query(
        runtime,
        &Arc::new(tabularis_lib::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "pg".to_string(),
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

async fn script(runtime: &RuntimeContext, tab: &str, statements: &[&str]) {
    let results = execute_query_batch(
        runtime,
        &Arc::new(tabularis_lib::runtime::state::ApplicationState::default()),
        &QueryCancellationState::default(),
        QueryRequestScope {
            session_id: None,
            request_id: None,
        },
        QueryResponsePolicy::Unbounded,
        "pg".to_string(),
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
    .expect("script runs");
    assert!(
        results.iter().all(|statement| statement.error.is_none()),
        "every statement of the script runs: {:?}",
        results.iter().map(|s| s.error.clone()).collect::<Vec<_>>()
    );
}

/// Whether `table` exists as seen from a tab that is not in the transaction,
/// which is what a refreshing Explorer would see.
async fn visible_to_others(runtime: &RuntimeContext, table: &str) -> bool {
    let result = run(
        runtime,
        "observer",
        &format!("SELECT to_regclass('public.{table}') IS NOT NULL"),
    )
    .await
    .unwrap();
    result.rows[0][0] == serde_json::json!(true)
}

/// Drops the tables when the test ends, even if an assertion panics.
async fn drop_tables(runtime: &RuntimeContext, tables: &[String]) {
    for table in tables {
        let _ = run(runtime, "cleanup", &format!("DROP TABLE IF EXISTS {table}")).await;
    }
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn schema_changed_follows_transactions_through_the_postgres_plugin() {
    tabularis_lib::drivers::registry::shutdown_external_drivers().await;
    let dir = tempfile::tempdir().unwrap();
    copy_plugin_into(&dir.path().join("plugins").join("postgresql"));
    let events = Arc::new(Recorded::default());
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            dir.path().to_path_buf(),
            dir.path().to_path_buf(),
        )),
        events.clone(),
        Arc::new(NoSecrets),
    );
    tabularis_lib::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections: vec![SavedConnection {
                managed_by: None,
                id: "pg".to_string(),
                name: "pg".to_string(),
                params: pg_params(),
                plugin_secret_keys: Vec::new(),
                group_id: None,
                sort_order: None,
                detect_json_in_text_columns: None,
                appearance: None,
                tag_ids: None,
                environment: None,
                managed: false,
            }],
            ..Default::default()
        },
    )
    .unwrap();
    install_process_prerequisites();
    bootstrap_application(
        runtime.clone(),
        BootstrapOptions {
            load_external_plugins: true,
            run_connection_migrations: false,
        },
    )
    .await
    .expect("bootstrap");

    let tag = uuid::Uuid::new_v4().simple().to_string();
    let name = |what: &str| format!("sc_{what}_{tag}");
    let tables: Vec<String> = [
        "auto", "commit", "rollback", "chain", "chained", "script_a", "script_b",
    ]
    .iter()
    .map(|what| name(what))
    .collect();
    let count = || events.schema_changes();

    // The plugin must report the session state, or none of this can work.
    run(&runtime, "probe", "BEGIN").await.unwrap();
    run(&runtime, "probe", "ROLLBACK").await.unwrap();
    let baseline = count();

    // DDL outside a transaction is announced at once, and already visible.
    run(
        &runtime,
        "tab",
        &format!("CREATE TABLE {} (id int)", name("auto")),
    )
    .await
    .unwrap();
    assert_eq!(count(), baseline + 1, "autocommit DDL announces at once");
    assert!(visible_to_others(&runtime, &name("auto")).await);

    // COMMIT: held while the transaction is open, announced once it ends.
    run(&runtime, "tab", "BEGIN").await.unwrap();
    run(
        &runtime,
        "tab",
        &format!("CREATE TABLE {} (id int)", name("commit")),
    )
    .await
    .unwrap();
    assert_eq!(count(), baseline + 1, "held while the transaction is open");
    assert!(
        !visible_to_others(&runtime, &name("commit")).await,
        "other connections cannot see it yet, so a refresh now would miss it"
    );
    run(&runtime, "tab", "COMMIT").await.unwrap();
    assert_eq!(count(), baseline + 2, "announced once the transaction ends");
    assert!(visible_to_others(&runtime, &name("commit")).await);

    // ROLLBACK: announced as well, and the table really is gone.
    run(&runtime, "tab", "BEGIN").await.unwrap();
    run(
        &runtime,
        "tab",
        &format!("CREATE TABLE {} (id int)", name("rollback")),
    )
    .await
    .unwrap();
    assert_eq!(count(), baseline + 2, "held again");
    run(&runtime, "tab", "ROLLBACK").await.unwrap();
    assert_eq!(count(), baseline + 3, "announced after the rollback");
    assert!(!visible_to_others(&runtime, &name("rollback")).await);

    // COMMIT AND CHAIN: announced at the commit although a new transaction is
    // already open, and the next change waits for the end of the chain.
    run(&runtime, "tab", "BEGIN").await.unwrap();
    run(
        &runtime,
        "tab",
        &format!("CREATE TABLE {} (id int)", name("chain")),
    )
    .await
    .unwrap();
    assert_eq!(count(), baseline + 3, "held before the commit");
    assert!(!visible_to_others(&runtime, &name("chain")).await);
    run(&runtime, "tab", "COMMIT AND CHAIN").await.unwrap();
    assert_eq!(
        count(),
        baseline + 4,
        "announced at the commit, although a new transaction is already open"
    );
    assert!(
        visible_to_others(&runtime, &name("chain")).await,
        "a refresh at this moment sees the table"
    );
    run(
        &runtime,
        "tab",
        &format!("CREATE TABLE {} (id int)", name("chained")),
    )
    .await
    .unwrap();
    assert_eq!(count(), baseline + 4, "held in the chained transaction");
    assert!(!visible_to_others(&runtime, &name("chained")).await);
    run(&runtime, "tab", "COMMIT").await.unwrap();
    assert_eq!(count(), baseline + 5, "announced when the chain ends");
    assert!(visible_to_others(&runtime, &name("chained")).await);

    // A script that crosses the boundary: what it committed is announced, what
    // follows is held by the new transaction.
    run(&runtime, "script", "BEGIN").await.unwrap();
    let (a, b) = (name("script_a"), name("script_b"));
    script(
        &runtime,
        "script",
        &[
            &format!("CREATE TABLE {a} (id int)"),
            "COMMIT AND CHAIN",
            &format!("CREATE TABLE {b} (id int)"),
        ],
    )
    .await;
    assert_eq!(count(), baseline + 6, "the committed table is announced");
    assert!(visible_to_others(&runtime, &a).await);
    assert!(
        !visible_to_others(&runtime, &b).await,
        "the table made after the boundary is still held"
    );
    run(&runtime, "script", "COMMIT").await.unwrap();
    assert_eq!(count(), baseline + 7, "announced when the chain ends");
    assert!(visible_to_others(&runtime, &b).await);

    drop_tables(&runtime, &tables).await;
    tabularis_lib::drivers::registry::shutdown_external_drivers().await;
}
