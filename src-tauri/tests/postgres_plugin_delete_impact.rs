//! Delete impact preview (issue #1714) through the real PostgreSQL plugin,
//! against a disposable local PostgreSQL: each test builds tables in its own
//! schema, checks the impact of deleting some rows, then deletes them through
//! the plugin and compares.
//!
//! Run with:
//! `TABULARIS_TEST_PG_PLUGIN_DIR=<dir holding .tabularium and the plugin binary> \
//!  cargo test --test postgres_plugin_delete_impact -- --ignored --test-threads=1`

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use tabularis_lib::application::delete_impact::{
    check_with_driver, DeleteAction, DeleteImpact, DeleteImpactRequest, DeleteImpactStatus,
    ImpactEntry,
};
use tabularis_lib::drivers::driver_trait::DatabaseDriver;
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

struct LiveHarness {
    driver: Arc<dyn DatabaseDriver>,
    params: ConnectionParams,
    schema: String,
    _serial: tokio::sync::MutexGuard<'static, ()>,
    // Keeps the scratch app directory with the plugin copy alive.
    _scratch: tempfile::TempDir,
}

impl LiveHarness {
    async fn setup() -> Self {
        let serial = REGISTRY_LOCK.lock().await;
        // A plugin left registered by an earlier test belongs to a finished
        // runtime, and its process is gone.
        registry::shutdown_external_drivers().await;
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
        let harness = Self {
            driver,
            params,
            schema: format!("delimp_1714_{}", Uuid::new_v4().simple()),
            _serial: serial,
            _scratch: scratch,
        };
        harness
            .exec(&format!("CREATE SCHEMA \"{}\"", harness.schema))
            .await;
        harness
    }

    async fn exec(&self, sql: &str) {
        self.driver
            .execute_query(&self.params, sql, None, 1, Some(self.schema.as_str()))
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    async fn count(&self, sql: &str) -> u64 {
        let result = self
            .driver
            .execute_query(&self.params, sql, None, 1, Some(self.schema.as_str()))
            .await
            .unwrap();
        match result.rows.first().and_then(|r| r.first()) {
            Some(Value::Number(n)) => n.as_u64().unwrap(),
            Some(Value::String(s)) => s.parse().unwrap(),
            other => panic!("unexpected count {other:?}"),
        }
    }

    async fn check(&self, table: &str, rows: Vec<HashMap<String, Value>>) -> DeleteImpact {
        check_with_driver(
            self.driver.as_ref(),
            &self.params,
            &DeleteImpactRequest {
                connection_id: "live-pg".into(),
                table: table.to_string(),
                schema: Some(self.schema.clone()),
                database: None,
                rows,
                force: false,
            },
        )
        .await
        .unwrap()
    }

    async fn delete(&self, table: &str, rows: &[HashMap<String, Value>]) -> Result<(), String> {
        for pk in rows {
            self.driver
                .delete_record(&self.params, table, pk, Some(self.schema.as_str()))
                .await?;
        }
        Ok(())
    }

    async fn teardown(&self) {
        let sql = format!("DROP SCHEMA IF EXISTS \"{}\" CASCADE", self.schema);
        if let Err(error) = self
            .driver
            .execute_query(&self.params, &sql, None, 1, None)
            .await
        {
            eprintln!("failed to drop test schema {}: {error}", self.schema);
        }
    }
}

fn pk(pairs: &[(&str, Value)]) -> HashMap<String, Value> {
    pairs
        .iter()
        .map(|(key, value)| (key.to_string(), value.clone()))
        .collect()
}

fn ids(values: &[i64]) -> Vec<HashMap<String, Value>> {
    values.iter().map(|id| pk(&[("id", json!(id))])).collect()
}

fn entry<'a>(impact: &'a DeleteImpact, table: &str) -> &'a ImpactEntry {
    impact
        .entries
        .iter()
        .find(|e| e.table == table)
        .unwrap_or_else(|| panic!("no entry for {table}: {:?}", impact.entries))
}

macro_rules! live_test {
    ($name:ident, $h:ident, $($body:tt)*) => {
        #[tokio::test]
        #[ignore]
        async fn $name() {
            let $h = LiveHarness::setup().await;
            let body = async {
                $($body)*
            };
            body.await;
            $h.teardown().await;
        }
    };
}

live_test!(test_delete_impact_counts_match_the_real_delete, h,
    let s = &h.schema;
    for sql in [
        format!("CREATE TABLE \"{s}\".authors (id int PRIMARY KEY)"),
        format!("CREATE TABLE \"{s}\".books (id int PRIMARY KEY, author_id int REFERENCES \"{s}\".authors(id) ON DELETE CASCADE)"),
        format!("CREATE TABLE \"{s}\".reviews (id int PRIMARY KEY, book_id int REFERENCES \"{s}\".books(id) ON DELETE CASCADE)"),
        format!("CREATE TABLE \"{s}\".fans (id int PRIMARY KEY, author_id int REFERENCES \"{s}\".authors(id) ON DELETE SET NULL)"),
        format!("CREATE TABLE \"{s}\".prizes (id int PRIMARY KEY, author_id int DEFAULT 3 REFERENCES \"{s}\".authors(id) ON DELETE SET DEFAULT)"),
        format!("INSERT INTO \"{s}\".authors VALUES (1), (2), (3)"),
        format!("INSERT INTO \"{s}\".books VALUES (10, 1), (11, 1), (12, 2), (13, 3)"),
        format!("INSERT INTO \"{s}\".reviews VALUES (100, 10), (101, 10), (102, 11), (103, 12), (104, 13)"),
        format!("INSERT INTO \"{s}\".fans VALUES (1000, 1), (1001, 2), (1002, NULL)"),
        format!("INSERT INTO \"{s}\".prizes VALUES (1, 1), (2, 3)"),
    ] {
        h.exec(&sql).await;
    }

    let impact = h.check("authors", ids(&[1, 2])).await;
    assert_eq!(impact.status, DeleteImpactStatus::Checked);
    assert!(!impact.blocked);
    let books = entry(&impact, "books");
    assert_eq!((books.action, books.rows, books.depth), (DeleteAction::Cascade, 3, 1));
    assert_eq!(books.schema.as_deref(), Some(s.as_str()));
    let reviews = entry(&impact, "reviews");
    assert_eq!((reviews.action, reviews.rows, reviews.depth), (DeleteAction::Cascade, 4, 2));
    assert_eq!(entry(&impact, "fans").action, DeleteAction::SetNull);
    assert_eq!(entry(&impact, "fans").rows, 2);
    assert_eq!(entry(&impact, "prizes").action, DeleteAction::SetDefault);
    assert_eq!(entry(&impact, "prizes").rows, 1);

    // The check wrote nothing.
    assert_eq!(h.count(&format!("SELECT count(*) FROM \"{s}\".reviews")).await, 5);

    h.delete("authors", &ids(&[1, 2])).await.unwrap();
    assert_eq!(h.count(&format!("SELECT count(*) FROM \"{s}\".books")).await, 4 - 3);
    assert_eq!(h.count(&format!("SELECT count(*) FROM \"{s}\".reviews")).await, 5 - 4);
    assert_eq!(h.count(&format!("SELECT count(*) FROM \"{s}\".fans WHERE author_id IS NULL")).await, 1 + 2);
    assert_eq!(h.count(&format!("SELECT count(*) FROM \"{s}\".prizes WHERE author_id = 3")).await, 2);
);

live_test!(test_delete_impact_no_action_blocks_and_the_delete_fails, h,
    let s = &h.schema;
    for sql in [
        format!("CREATE TABLE \"{s}\".customers (code text PRIMARY KEY)"),
        format!("CREATE TABLE \"{s}\".invoices (id int PRIMARY KEY, customer text REFERENCES \"{s}\".customers(code))"),
        format!("INSERT INTO \"{s}\".customers VALUES ('o''brien'), ('free')"),
        format!("INSERT INTO \"{s}\".invoices VALUES (1, 'o''brien'), (2, 'o''brien')"),
    ] {
        h.exec(&sql).await;
    }
    let blocked = vec![pk(&[("code", json!("o'brien"))])];
    let impact = h.check("customers", blocked.clone()).await;
    assert!(impact.blocked);
    let invoices = entry(&impact, "invoices");
    assert_eq!((invoices.action, invoices.rows), (DeleteAction::Block, 2));
    assert!(h.delete("customers", &blocked).await.is_err());

    let free = h.check("customers", vec![pk(&[("code", json!("free"))])]).await;
    assert!(free.entries.is_empty());
    assert!(!free.blocked);
);

live_test!(test_delete_impact_composite_keys_match_row_by_row, h,
    let s = &h.schema;
    for sql in [
        format!("CREATE TABLE \"{s}\".orders (year int, no int, PRIMARY KEY (year, no))"),
        format!("CREATE TABLE \"{s}\".lines (id int PRIMARY KEY, y int, n int, FOREIGN KEY (y, n) REFERENCES \"{s}\".orders(year, no) ON DELETE CASCADE)"),
        format!("INSERT INTO \"{s}\".orders VALUES (2025, 1), (2025, 2), (2026, 1), (2026, 2)"),
        format!("INSERT INTO \"{s}\".lines VALUES (1, 2025, 1), (2, 2025, 2), (3, 2026, 1), (4, 2026, 2), (5, 2026, 2)"),
    ] {
        h.exec(&sql).await;
    }
    let rows = vec![
        pk(&[("year", json!(2025)), ("no", json!(1))]),
        pk(&[("year", json!(2026)), ("no", json!(2))]),
    ];
    let impact = h.check("orders", rows.clone()).await;
    assert_eq!(entry(&impact, "lines").rows, 3);
    assert_eq!(entry(&impact, "lines").columns, vec!["y", "n"]);
    h.delete("orders", &rows).await.unwrap();
    assert_eq!(h.count(&format!("SELECT count(*) FROM \"{s}\".lines")).await, 2);
);

// A cascade into another schema, and a further cascade from there into a
// third, are counted although the request names only the target's schema.
// A quoted "Parents" stays a different table from parents.
live_test!(test_delete_impact_follows_references_from_other_schemas, h,
    let s = &h.schema;
    let billing = format!("{s}_billing");
    let audit = format!("{s}_audit");
    for sql in [
        format!("CREATE SCHEMA \"{billing}\""),
        format!("CREATE SCHEMA \"{audit}\""),
        format!("CREATE TABLE \"{s}\".parents (id int PRIMARY KEY)"),
        format!("CREATE TABLE \"{s}\".\"Parents\" (id int PRIMARY KEY)"),
        format!("CREATE TABLE \"{billing}\".lines (id int PRIMARY KEY, parent_id int REFERENCES \"{s}\".parents(id) ON DELETE CASCADE)"),
        format!("CREATE TABLE \"{audit}\".notes (id int PRIMARY KEY, line_id int REFERENCES \"{billing}\".lines(id) ON DELETE CASCADE)"),
        format!("INSERT INTO \"{s}\".parents VALUES (1), (2)"),
        format!("INSERT INTO \"{s}\".\"Parents\" VALUES (1)"),
        format!("INSERT INTO \"{billing}\".lines VALUES (10, 1), (11, 1), (12, 2)"),
        format!("INSERT INTO \"{audit}\".notes VALUES (100, 10), (101, 12)"),
    ] {
        h.exec(&sql).await;
    }

    let impact = h.check("parents", ids(&[1])).await;
    assert_eq!(impact.status, DeleteImpactStatus::Checked);
    let lines = entry(&impact, "lines");
    assert_eq!((lines.action, lines.rows, lines.depth), (DeleteAction::Cascade, 2, 1));
    assert_eq!(lines.schema.as_deref(), Some(billing.as_str()));
    let notes = entry(&impact, "notes");
    assert_eq!((notes.rows, notes.depth), (1, 2));
    assert_eq!(notes.schema.as_deref(), Some(audit.as_str()));
    assert!(!impact.limit_reached);

    let quoted = h.check("Parents", ids(&[1])).await;
    assert!(quoted.entries.is_empty(), "{:?}", quoted.entries);

    h.delete("parents", &ids(&[1])).await.unwrap();
    assert_eq!(h.count(&format!("SELECT count(*) FROM \"{billing}\".lines")).await, 1);
    assert_eq!(h.count(&format!("SELECT count(*) FROM \"{audit}\".notes")).await, 1);

    for schema in [&audit, &billing] {
        h.exec(&format!("DROP SCHEMA \"{schema}\" CASCADE")).await;
    }
);
