//! Importing into an existing table by key (issue #1716) through the real
//! PostgreSQL plugin, against a disposable local PostgreSQL: each test runs
//! the statements the import builds, in one transaction through the plugin, in
//! a schema of its own.
//!
//! Run with:
//! `TABULARIS_TEST_PG_PLUGIN_DIR=<dir holding .tabularium and the plugin binary> \
//!  cargo test --test postgres_plugin_import_row_modes -- --ignored --test-threads=1`

use std::path::Path;
use std::sync::Arc;
use tabularis_lib::application::import_row_modes::{
    count_existing, strategy, write_statements, Batch, RowMode, Strategy,
};
use tabularis_lib::drivers::driver_trait::{DatabaseDriver, SqlDialect};
use tabularis_lib::drivers::registry;
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use uuid::Uuid;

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

fn env(name: &str, default: &str) -> String {
    std::env::var(format!("TABULARIS_TEST_PG_{name}")).unwrap_or_else(|_| default.to_string())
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

/// The driver registry is process-wide, so the tests do not overlap.
static REGISTRY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct Items {
    driver: Arc<dyn DatabaseDriver>,
    params: ConnectionParams,
    schema: String,
    _serial: tokio::sync::MutexGuard<'static, ()>,
    // Keeps the scratch app directory with the plugin copy alive.
    _scratch: tempfile::TempDir,
}

impl Items {
    /// `items` keyed by (org, code), holding (1, a, Old A) and (1, c, Old C).
    async fn setup() -> Self {
        let serial = REGISTRY_LOCK.lock().await;
        tabularis_lib::drivers::registry::shutdown_external_drivers().await;
        let scratch = tempfile::tempdir().expect("scratch app directory");
        copy_plugin_into(&scratch.path().join("plugins").join("postgresql"));
        tabularis_lib::runtime::bootstrap::install_process_prerequisites();
        let runtime = tabularis_lib::runtime::RuntimeContext::new(
            Arc::new(tabularis_lib::runtime::paths::FixedRuntimePaths::new(
                scratch.path().to_path_buf(),
                scratch.path().to_path_buf(),
            )),
            Arc::new(tabularis_lib::runtime::events::NoopRuntimeEvents),
            Arc::new(NoSecrets),
        );
        let _ = tabularis_lib::runtime::bootstrap::bootstrap_application(
            runtime,
            tabularis_lib::runtime::bootstrap::BootstrapOptions {
                load_external_plugins: true,
                run_connection_migrations: false,
            },
        )
        .await;
        let driver = registry::get_driver("postgresql")
            .await
            .expect("postgresql plugin must be registered");
        let params = pg_params();
        driver
            .test_connection(&params)
            .await
            .expect("PostgreSQL must be reachable through the plugin");
        let items = Self {
            driver,
            params,
            schema: format!("import_1716_{}", Uuid::new_v4().simple()),
            _serial: serial,
            _scratch: scratch,
        };
        for sql in [
            format!("CREATE SCHEMA \"{}\" AUTHORIZATION CURRENT_USER", items.schema),
            format!(
                "CREATE TABLE \"{}\".items (org INTEGER, code TEXT, name TEXT NOT NULL, PRIMARY KEY (org, code))",
                items.schema
            ),
            format!(
                "INSERT INTO \"{}\".items VALUES (1, 'a', 'Old A'), (1, 'c', 'Old C')",
                items.schema
            ),
        ] {
            items
                .driver
                .execute_query(&items.params, &sql, None, 1, None)
                .await
                .expect("set up the items table");
        }
        items
    }

    fn table(&self) -> String {
        format!("\"{}\".\"items\"", self.schema)
    }

    /// Writes `rows` (org, code, name literals) in `mode` and returns how many
    /// of them had a key that existed, as the import counts it.
    async fn import(
        &self,
        mode: RowMode,
        strategy: Strategy,
        rows: &[[&str; 3]],
    ) -> Result<usize, String> {
        self.import_columns(mode, strategy, ["org", "code", "name"], rows)
            .await
    }

    /// [`Self::import`] into `columns`, the first two being the key.
    async fn import_columns(
        &self,
        mode: RowMode,
        strategy: Strategy,
        columns: [&str; 3],
        rows: &[[&str; 3]],
    ) -> Result<usize, String> {
        let table = self.table();
        let columns: Vec<String> = columns.iter().map(|c| format!("\"{c}\"")).collect();
        let rows: Vec<Vec<String>> = rows
            .iter()
            .map(|r| r.iter().map(|v| v.to_string()).collect())
            .collect();
        let batch = Batch {
            table: &table,
            columns: &columns,
            key: &[0, 1],
            rows: &rows,
        };
        let mut statements = vec![count_existing(&batch)];
        statements.extend(write_statements(
            mode,
            strategy,
            Some(SqlDialect::Postgres),
            &batch,
        ));
        let results = self
            .driver
            .execute_in_transaction(&self.params, &statements, Some(&self.schema))
            .await?;
        let count = results[0].rows[0][0].clone();
        Ok(match count {
            serde_json::Value::Number(n) => n.as_u64().unwrap() as usize,
            serde_json::Value::String(s) => s.parse().unwrap(),
            other => panic!("unexpected count {other}"),
        })
    }

    async fn rows(&self) -> Vec<String> {
        let result = self
            .driver
            .execute_query(
                &self.params,
                &format!(
                    "SELECT org || '/' || code || '=' || name FROM {} ORDER BY org, code",
                    self.table()
                ),
                None,
                1,
                None,
            )
            .await
            .expect("read items");
        result
            .rows
            .iter()
            .map(|row| row[0].as_str().unwrap().to_string())
            .collect()
    }

    async fn teardown(&self) {
        let _ = self
            .driver
            .execute_query(
                &self.params,
                &format!("DROP SCHEMA IF EXISTS \"{}\" CASCADE", self.schema),
                None,
                1,
                None,
            )
            .await;
    }
}

// Quoted like every value the import sends for a column that is not boolean.
const NEW_ROWS: &[[&str; 3]] = &[["'1'", "'a'", "'New A'"], ["'1'", "'b'", "'New B'"]];

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn on_conflict_updates_upserts_and_skips_on_a_composite_key() {
    assert_eq!(
        strategy(Some(SqlDialect::Postgres), false, false),
        Strategy::OnConflict
    );
    for (mode, want) in [
        (RowMode::Update, vec!["1/a=New A", "1/c=Old C"]),
        (RowMode::Upsert, vec!["1/a=New A", "1/b=New B", "1/c=Old C"]),
        (RowMode::Skip, vec!["1/a=Old A", "1/b=New B", "1/c=Old C"]),
    ] {
        let items = Items::setup().await;
        let existing = items.import(mode, Strategy::OnConflict, NEW_ROWS).await;
        let rows = items.rows().await;
        items.teardown().await;
        assert_eq!(existing, Ok(1), "{mode:?}");
        assert_eq!(rows, want, "{mode:?}");
    }
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_failing_statement_rolls_back_the_whole_batch() {
    let items = Items::setup().await;
    // Update runs one statement per row: the second breaks NOT NULL after the
    // first was already written in the same transaction.
    let result = items
        .import(
            RowMode::Update,
            Strategy::OnConflict,
            &[["'1'", "'a'", "'New A'"], ["'1'", "'c'", "NULL"]],
        )
        .await;
    let rows = items.rows().await;
    items.teardown().await;
    assert!(result.is_err(), "the NULL name should fail the batch");
    assert_eq!(rows, vec!["1/a=Old A", "1/c=Old C"]);
}

/// `name` is NOT NULL without a default and the import leaves it out: rows
/// that exist are still updated or skipped, and only a new row fails (#1916).
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn existing_rows_are_written_without_a_value_for_a_required_column() {
    let strategy = strategy(Some(SqlDialect::Postgres), false, true);
    for mode in [RowMode::Skip, RowMode::Upsert] {
        let items = Items::setup().await;
        items
            .driver
            .execute_query(
                &items.params,
                &format!("ALTER TABLE {} ADD COLUMN price INTEGER", items.table()),
                None,
                1,
                None,
            )
            .await
            .expect("add the price column");
        let columns = ["org", "code", "price"];
        let existing = items
            .import_columns(mode, strategy, columns, &[["'1'", "'a'", "'5'"]])
            .await;
        let new = items
            .import_columns(mode, strategy, columns, &[["'1'", "'b'", "'5'"]])
            .await;
        let rows = items.rows().await;
        items.teardown().await;
        assert_eq!(existing, Ok(1), "{mode:?}");
        assert!(new.is_err(), "{mode:?}: a new row needs a name");
        assert_eq!(rows, vec!["1/a=Old A", "1/c=Old C"], "{mode:?}");
    }
}
