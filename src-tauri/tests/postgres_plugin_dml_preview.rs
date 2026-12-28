//! Row count and preview of an `UPDATE` or `DELETE` (issues #1404 and #1844)
//! through the real PostgreSQL plugin, against a disposable local PostgreSQL:
//! each test builds tables in its own schema, previews a statement, then runs
//! it in a transaction that is rolled back and compares.
//!
//! Run with:
//! `TABULARIS_TEST_PG_PLUGIN_DIR=<dir holding .tabularium and the plugin binary> \
//!  cargo test --test postgres_plugin_dml_preview -- --ignored --test-threads=1`

use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use tabularis_lib::application::dml_preview::{
    preview_before_approval, preview_with_driver, DmlPreview, DmlPreviewRequest,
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
            schema: format!("dmlprev_1844_{}", Uuid::new_v4().simple()),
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
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
        match result.rows.first().and_then(|r| r.first()) {
            Some(Value::Number(n)) => n.as_u64().unwrap(),
            Some(Value::String(s)) => s.parse().unwrap(),
            other => panic!("{sql}: unexpected count {other:?}"),
        }
    }

    fn request(&self, sql: &str, limit: u32) -> DmlPreviewRequest {
        DmlPreviewRequest {
            connection_id: "live-pg".into(),
            sql: sql.into(),
            schema: Some(self.schema.clone()),
            database: None,
            limit: Some(limit),
        }
    }

    async fn preview(&self, sql: &str, limit: u32) -> DmlPreview {
        preview_before_approval(self.driver.as_ref(), &self.params, self.request(sql, limit))
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"))
    }

    /// Rows `statement` really affects, as PostgreSQL counts them. The
    /// function raises at the end, so nothing it did stays.
    async fn affected(&self, statement: &str, role: Option<&str>) -> u64 {
        let set_role = role.map_or(String::new(), |role| format!("SET LOCAL ROLE {role};"));
        let body = format!(
            "DO $do$ DECLARE n bigint; BEGIN {set_role} {statement}; \
             GET DIAGNOSTICS n = ROW_COUNT; RAISE EXCEPTION 'affected=%', n; END $do$"
        );
        let error = self
            .driver
            .execute_query(&self.params, &body, None, 1, Some(self.schema.as_str()))
            .await
            .unwrap_err();
        let digits: String = error
            .split("affected=")
            .nth(1)
            .unwrap_or_else(|| panic!("{statement}: {error}"))
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        digits.parse().unwrap()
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

const CUSTOMERS: [&str; 2] = [
    "CREATE TABLE customers (id int PRIMARY KEY, name text, country text, tier text, \
     spent numeric(10, 2), since date, \"Mixed Case\" int)",
    // 13 customers in FR, 40 in all.
    "INSERT INTO customers SELECT g, 'customer ' || g, \
     CASE WHEN g <= 13 THEN 'FR' WHEN g <= 25 THEN 'DE' ELSE 'ES' END, \
     CASE WHEN g % 4 = 0 THEN NULL ELSE 'tier ' || (g % 3) END, \
     g * 1.5, DATE '2026-01-01' + g, g % 5 FROM generate_series(1, 40) g",
];

live_test!(the_count_is_what_postgres_affects_for_every_accepted_shape, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    for (statement, expected) in [
        ("UPDATE customers SET country = 'DE' WHERE country = 'FR'", 13),
        ("DELETE FROM customers WHERE country = 'FR'", 13),
        ("DELETE FROM customers WHERE country = 'XX'", 0),
        ("UPDATE customers SET tier = NULL", 40),
        ("DELETE FROM customers", 40),
        ("UPDATE customers AS c SET tier = upper(c.tier), spent = c.spent * 2 WHERE c.id <= 10", 10),
        ("DELETE FROM customers WHERE id IN (1, 2, 3, 99)", 3),
        ("DELETE FROM customers WHERE id NOT IN (1, 2, 3)", 37),
        ("DELETE FROM customers WHERE id BETWEEN 5 AND 9", 5),
        ("DELETE FROM customers WHERE id NOT BETWEEN 5 AND 9", 35),
        ("DELETE FROM customers WHERE name LIKE 'customer 1%'", 11),
        ("DELETE FROM customers WHERE name NOT ILIKE 'CUSTOMER 1%'", 29),
        ("DELETE FROM customers WHERE tier IS NULL", 10),
        ("DELETE FROM customers WHERE tier = 'tier 1' IS NULL", 10),
        ("DELETE FROM customers WHERE NOT tier = 'tier 1'", 20),
        ("DELETE FROM customers WHERE country = 'FR' OR country = 'DE' AND id > 20", 18),
        ("DELETE FROM customers WHERE since < '2026-01-11'::date", 9),
        ("DELETE FROM customers WHERE spent >= CAST('30' AS numeric) AND id % 2 = 0", 11),
        ("DELETE FROM customers WHERE \"Mixed Case\" = -1 + 1", 8),
        ("DELETE FROM customers WHERE coalesce(tier, 'none') = 'none'", 10),
        ("DELETE FROM customers WHERE length(btrim(name)) = 10", 9),
    ] {
        let preview = h.preview(statement, 10).await;
        assert_eq!(preview.matched_rows, expected, "{statement}");
        assert_eq!(h.affected(statement, None).await, expected, "{statement}");
        assert_eq!(preview.result.rows.len() as u64, expected.min(10), "{statement}");
        assert_eq!(preview.truncated, expected > 10, "{statement}");
        assert!(!preview.row_security, "{statement}");
    }
    assert_eq!(h.count("SELECT count(*) FROM customers").await, 40);
    assert_eq!(h.count("SELECT count(*) FROM customers WHERE country = 'FR'").await, 13);
);

live_test!(an_update_shows_current_and_proposed_values, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    let preview = h
        .preview("UPDATE customers SET country = 'DE', id = id + 100 WHERE country = 'FR'", 10)
        .await;
    assert_eq!(
        preview.result.columns[..5],
        ["country (current)", "country (proposed)", "id (current)", "id (proposed)", "id"]
    );
    for row in &preview.result.rows {
        assert_eq!(row[0], json!("FR"));
        assert_eq!(row[1], json!("DE"));
        assert_eq!(row[3].as_i64().unwrap(), row[2].as_i64().unwrap() + 100);
        assert_eq!(row[4], row[2]);
    }

    // Names that look like the preview's own, and a row of nothing but NULLs.
    h.exec("CREATE TABLE odd (matching_rows int, counted int, \"counted (current)\" int)").await;
    h.exec("INSERT INTO odd VALUES (NULL, NULL, NULL)").await;
    let preview = h.preview("UPDATE odd SET counted = NULL", 10).await;
    assert_eq!(preview.matched_rows, 1);
    assert_eq!(preview.result.rows, [vec![Value::Null; 5]]);
);

live_test!(the_editor_preview_counts_past_its_limit, h,
    h.exec("CREATE TABLE big (id int)").await;
    h.exec("INSERT INTO big SELECT generate_series(1, 2500)").await;
    let preview = preview_with_driver(
        h.driver.as_ref(),
        &h.params,
        h.request("DELETE FROM big WHERE id > 0;", 100),
    )
    .await
    .unwrap();
    assert_eq!(preview.matched_rows, 2500);
    assert_eq!(preview.result.rows.len(), 100);
    assert!(preview.truncated);
);

live_test!(triggers_of_children_and_partitions_are_reported_once, h,
    for sql in [
        "CREATE FUNCTION skip() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END'",
        "CREATE TABLE parent (id int)",
        "CREATE TABLE child () INHERITS (parent)",
        "INSERT INTO parent VALUES (1), (2)",
        "INSERT INTO child VALUES (3), (4)",
        "CREATE TRIGGER keep BEFORE DELETE ON child FOR EACH ROW EXECUTE FUNCTION skip()",
        "CREATE TRIGGER quiet AFTER DELETE ON child FOR EACH STATEMENT EXECUTE FUNCTION skip()",
        "CREATE TABLE part (id int, k text) PARTITION BY LIST (k)",
        "CREATE TABLE part_a PARTITION OF part FOR VALUES IN ('a')",
        "CREATE TABLE part_b PARTITION OF part FOR VALUES IN ('b')",
        "INSERT INTO part VALUES (1, 'a'), (2, 'b'), (3, 'b')",
        "CREATE TRIGGER note AFTER DELETE ON part FOR EACH ROW EXECUTE FUNCTION skip()",
    ] {
        h.exec(sql).await;
    }
    // The child's row trigger keeps its rows: 4 match, 2 go.
    let preview = h.preview("DELETE FROM parent", 10).await;
    assert_eq!((preview.matched_rows, preview.triggers), (4, 1));
    assert_eq!(h.affected("DELETE FROM parent", None).await, 2);

    let preview = h.preview("DELETE FROM part", 10).await;
    assert_eq!((preview.matched_rows, preview.triggers), (3, 1));
    let preview = h.preview("DELETE FROM part_a", 10).await;
    assert_eq!((preview.matched_rows, preview.triggers), (1, 1));
);

live_test!(row_level_security_is_reported_to_the_roles_it_applies_to, h,
    let role = format!("{}_app", h.schema);
    let schema = h.schema.clone();
    for sql in [
        "CREATE TABLE docs (id int, owner text)".to_string(),
        format!("INSERT INTO docs SELECT g, CASE WHEN g <= 4 THEN '{role}' ELSE 'other' END FROM generate_series(1, 10) g"),
        "ALTER TABLE docs ENABLE ROW LEVEL SECURITY".to_string(),
        "CREATE POLICY r ON docs FOR SELECT USING (owner = current_user)".to_string(),
        "CREATE POLICY d ON docs FOR DELETE USING (true)".to_string(),
        format!("CREATE ROLE {role} LOGIN PASSWORD 'app'"),
        format!("GRANT USAGE ON SCHEMA \"{schema}\" TO {role}"),
        format!("GRANT SELECT, DELETE ON docs TO {role}"),
    ] {
        h.exec(&sql).await;
    }
    // The owner bypasses the policies.
    let preview = h.preview("DELETE FROM docs", 10).await;
    assert_eq!((preview.matched_rows, preview.row_security), (10, false));

    let params = ConnectionParams {
        username: Some(role.clone()),
        password: Some("app".into()),
        ..h.params.clone()
    };
    let preview = preview_before_approval(h.driver.as_ref(), &params, h.request("DELETE FROM docs", 10))
        .await;
    let removed = h.affected("DELETE FROM docs", Some(&role)).await;
    h.exec(&format!("DROP OWNED BY {role}")).await;
    h.exec(&format!("DROP ROLE {role}")).await;

    // The role may read 4 rows but delete all 10: the notice is needed.
    let preview = preview.unwrap();
    assert_eq!((preview.matched_rows, preview.row_security), (4, true));
    assert_eq!(removed, 10);
);

live_test!(text_is_matched_as_it_will_run, h,
    h.exec("CREATE TABLE quotes (note text)").await;
    h.exec("INSERT INTO quotes VALUES ('a\u{201D}b'), ('a\u{201D}b'), ('a\"b')").await;
    let statement = "DELETE FROM quotes WHERE note = 'a\u{201D}b'";
    assert_eq!(h.preview(statement, 10).await.matched_rows, 2);
    assert_eq!(h.affected(statement, None).await, 2);
);

live_test!(what_cannot_be_counted_is_refused_and_nothing_runs, h,
    for sql in [
        "CREATE TABLE t (id int)",
        "INSERT INTO t VALUES (1), (2)",
        "CREATE VIEW v AS SELECT * FROM t",
        "CREATE SEQUENCE calls",
    ] {
        h.exec(sql).await;
    }
    for (statement, reason) in [
        ("DELETE FROM v", "Preview works on tables only"),
        ("DELETE FROM missing", "was not found"),
        ("UPDATE t SET id = nextval('calls')", "does not evaluate the function nextval()"),
        ("DELETE FROM t WHERE id IN (SELECT 1)", "does not support subqueries"),
        ("DELETE FROM t WHERE nope = 1", "nope"),
    ] {
        let error = preview_before_approval(h.driver.as_ref(), &h.params, h.request(statement, 10))
            .await
            .unwrap_err();
        assert!(error.contains(reason), "{statement}: {error}");
    }
    assert_eq!(h.count("SELECT count(*) FROM t").await, 2);
    assert_eq!(h.count("SELECT last_value + is_called::int FROM calls").await, 1);
);
