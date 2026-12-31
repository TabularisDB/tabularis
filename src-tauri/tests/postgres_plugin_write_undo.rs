//! Undo of a committed MCP write (issue #1845) through the real PostgreSQL
//! plugin, against a disposable local PostgreSQL. Each test works in a schema
//! of its own.
//!
//! Run with:
//! `TABULARIS_TEST_PG_PLUGIN_DIR=<dir holding .tabularium and the plugin binary> \
//!  cargo test --test postgres_plugin_write_undo -- --ignored --test-threads=1`

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tabularis_lib::ai_undo::{Captured, NoUndo};
use tabularis_lib::application::ai::{self, AiCommand};
use tabularis_lib::application::write_undo::capture::{self, WriteCall, Written};
use tabularis_lib::application::write_undo::restore::{restore, UndoError, UndoOutcome};
use tabularis_lib::drivers::driver_trait::{DatabaseDriver, QuerySession};
use tabularis_lib::drivers::registry;
use tabularis_lib::models::{ConnectionParams, DatabaseSelection};
use tabularis_lib::runtime::state::ApplicationState;
use tabularis_lib::runtime::RuntimeContext;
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
    declare_write_undo(&plugins.join(".tabularium"));
}

/// The plugin release CI installs predates the `write_undo` capability, so the
/// scratch copy of its manifest declares it.
fn declare_write_undo(manifest: &Path) {
    let text = std::fs::read_to_string(manifest).unwrap();
    let mut json: Value = serde_json::from_str(&text).unwrap();
    json["capabilities"]["write_undo"] = Value::Bool(true);
    std::fs::write(manifest, json.to_string()).unwrap();
}

/// The driver registry is process-wide, so the tests do not overlap.
static REGISTRY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct LiveHarness {
    driver: Arc<dyn DatabaseDriver>,
    params: ConnectionParams,
    schema: String,
    runtime: RuntimeContext,
    scratch: tempfile::TempDir,
    _serial: tokio::sync::MutexGuard<'static, ()>,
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
        let runtime = RuntimeContext::new(
            Arc::new(tabularis_lib::runtime::paths::FixedRuntimePaths::new(
                scratch.path().to_path_buf(),
                scratch.path().to_path_buf(),
            )),
            Arc::new(tabularis_lib::runtime::events::NoopRuntimeEvents),
            Arc::new(NoSecrets),
        );
        let _ = tabularis_lib::runtime::bootstrap::bootstrap_application(
            runtime.clone(),
            tabularis_lib::runtime::bootstrap::BootstrapOptions {
                load_external_plugins: true,
                run_connection_migrations: false,
            },
        )
        .await;
        let driver = registry::get_driver("postgresql")
            .await
            .expect("postgresql plugin must be registered");
        let harness = Self {
            driver,
            params: pg_params(),
            schema: format!("undo_1845_{}", Uuid::new_v4().simple()),
            runtime,
            scratch,
            _serial: serial,
        };
        harness.exec("CREATE SCHEMA {s}").await;
        harness
    }

    /// `{s}` in a statement is the schema of the test.
    fn sql(&self, sql: &str) -> String {
        sql.replace("{s}", &self.schema)
    }

    async fn exec(&self, sql: &str) {
        let sql = self.sql(sql);
        self.driver
            .execute_query(&self.params, &sql, None, 1, None)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    async fn text(&self, sql: &str) -> Option<String> {
        let sql = self.sql(sql);
        let result = self
            .driver
            .execute_query(&self.params, &sql, None, 1, None)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
        result.rows[0][0].as_str().map(str::to_string)
    }

    /// Everything in a table, as one digest of PostgreSQL's own row text.
    async fn digest(&self, table: &str) -> Option<String> {
        self.text(&format!(
            "SELECT count(*) || ':' || md5(string_agg(r::text, E'\\n' ORDER BY r::text)) \
             FROM {{s}}.{table} r"
        ))
        .await
    }

    async fn write_as(
        &self,
        params: &ConnectionParams,
        sql: &str,
        capture: bool,
    ) -> Result<Written, String> {
        capture::execute(WriteCall {
            driver: self.driver.as_ref(),
            params,
            sql: &self.sql(sql),
            kind: "write",
            limit: Some(100),
            capture,
        })
        .await
    }

    async fn write(&self, sql: &str) -> Written {
        self.write_as(&self.params, sql, true)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"))
    }

    async fn captured(&self, sql: &str) -> Captured {
        let undo = self.write(sql).await.undo;
        *undo.unwrap_or_else(|reason| panic!("{sql}: {reason:?}"))
    }

    async fn reason(&self, sql: &str) -> NoUndo {
        match self.write(sql).await.undo {
            Err(reason) => reason,
            Ok(_) => panic!("{sql}: undo is offered"),
        }
    }

    async fn undo(&self, captured: &Captured) -> Result<UndoOutcome, UndoError> {
        restore(self.driver.as_ref(), &self.params, captured).await
    }

    async fn conflicts(&self, captured: &Captured) -> Vec<String> {
        match self.undo(captured).await.unwrap() {
            UndoOutcome::Conflict { keys, total } => {
                assert_eq!(keys.len(), total);
                keys
            }
            other => panic!("expected a conflict, got {other:?}"),
        }
    }

    /// Writes, undoes, and expects the table to be what it was.
    async fn round_trip(&self, table: &str, sql: &str) {
        let before = self.digest(table).await;
        let captured = self.captured(sql).await;
        assert_ne!(self.digest(table).await, before, "{sql}: nothing changed");
        let outcome = self
            .undo(&captured)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e:?}"));
        assert_eq!(
            outcome,
            UndoOutcome::Undone {
                rows: captured.before.len()
            },
            "{sql}"
        );
        assert_eq!(self.digest(table).await, before, "{sql}");
    }

    /// Another user's connection with a transaction of its own.
    async fn other(&self, sql: &str) {
        let sql = self.sql(sql);
        let session = QuerySession {
            id: &self.schema,
            manual_commit: true,
        };
        self.driver
            .execute_query_in_session(&self.params, &sql, None, 1, None, Some(session))
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"));
    }

    /// Waits until a statement of this test waits for a lock.
    async fn someone_waits(&self) {
        for _ in 0..200 {
            let waiting = self
                .text(
                    "SELECT count(*)::text FROM pg_stat_activity \
                     WHERE wait_event_type = 'Lock'",
                )
                .await;
            if waiting.as_deref() != Some("0") {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("nothing waited for the lock");
    }

    /// A login of its own, dropped with the schema.
    async fn role(&self, setup: &[&str]) -> ConnectionParams {
        self.exec("CREATE ROLE {s} LOGIN PASSWORD 'undo'").await;
        self.exec("GRANT USAGE ON SCHEMA {s} TO {s}").await;
        for sql in setup {
            self.exec(sql).await;
        }
        ConnectionParams {
            username: Some(self.schema.clone()),
            password: Some("undo".to_string()),
            ..self.params.clone()
        }
    }

    async fn teardown(&self) {
        for sql in [
            "DROP SCHEMA IF EXISTS {s} CASCADE",
            "DROP ROLE IF EXISTS {s}",
        ] {
            let sql = self.sql(sql);
            if let Err(error) = self
                .driver
                .execute_query(&self.params, &sql, None, 1, None)
                .await
            {
                eprintln!("{sql}: {error}");
            }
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
    "CREATE TABLE {s}.customers (id int PRIMARY KEY, name text, country text, email text UNIQUE)",
    "INSERT INTO {s}.customers SELECT g, 'customer ' || g, \
     CASE WHEN g <= 13 THEN 'FR' ELSE 'DE' END, 'c' || g || '@example.com' \
     FROM generate_series(1, 20) g",
];
const FR_TO_DE: &str = "UPDATE {s}.customers SET country = 'DE' WHERE country = 'FR'";
const DELETE_FR: &str = "DELETE FROM {s}.customers WHERE country = 'FR'";

live_test!(an_update_and_a_delete_come_back, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    for sql in [
        FR_TO_DE,
        DELETE_FR,
        "UPDATE {s}.customers AS c SET name = upper(c.name), email = NULL WHERE c.id IN (1, 2)",
        "UPDATE {s}.customers SET name = 'it''s new'",
        "DELETE FROM {s}.customers",
        "DELETE FROM {s}.customers;",
    ] {
        h.round_trip("customers", sql).await;
    }
);

live_test!(every_kind_of_value_comes_back_exactly, h,
    for sql in [
        "CREATE TYPE {s}.mood AS ENUM ('sad', 'it''s \\ fine')",
        "CREATE DOMAIN {s}.positive AS int CHECK (VALUE > 0)",
        "CREATE TYPE {s}.pair AS (a int, b text)",
        "CREATE TABLE {s}.kinds (a int, b text, big bytea, f4 real, f8 double precision, \
         n numeric, n2 numeric(10, 2), c char(5), vc varchar(20), ts timestamp, tz timestamptz(3), \
         d date, t time, iv interval, j json, jb jsonb, arr int[], tarr text[], m {s}.mood, \
         p {s}.positive, pr {s}.pair, u uuid, b4 bit(4), vb varbit, ip inet, mo money, x xml, \
         ok boolean, r int4range, ch \"char\", vec tsvector, reg regclass, \"Odd \"\"Name\" text, \
         twice int GENERATED ALWAYS AS (a * 2) STORED, PRIMARY KEY (b, a))",
        "INSERT INTO {s}.kinds VALUES (1, 'x''y \\ z', decode(repeat('00ff', 150000), 'hex'), \
         0.1, 0.1::float8 + 0.2, 12345678901234567890.123456789, 1.10, 'ab', '', \
         '2026-01-02 03:04:05.678901', '2026-07-01 12:00:00.123+02', 'infinity', '23:59:59.5', \
         '1 year -2 days 03:00', '{\"a\":  1, \"a\": 2}', '{\"b\": [1, null]}', '{1,NULL,3}', \
         ARRAY['a,b', NULL, 'NULL', '', 'q\"\\'], 'it''s \\ fine', 7, ROW(NULL, 'x')::{s}.pair, \
         '0f8fad5b-d9cb-469f-a165-70867728950e', B'1010', B'10101', '10.0.0.1/8', 1234.5, \
         '<a>1</a><b/>', true, '[1,5)', 'q', 'a:1 b:2', 'pg_class', E'tab\\tline\\nend')",
        "INSERT INTO {s}.kinds (a, b, f8, f4, pr) \
         VALUES (2, '', 'NaN', '-Infinity', ROW(NULL, NULL)::{s}.pair), (3, 'plain', -0.0, NULL, NULL)",
    ] {
        h.exec(sql).await;
    }
    h.round_trip("kinds", "DELETE FROM {s}.kinds").await;
    h.round_trip(
        "kinds",
        "UPDATE {s}.kinds SET big = NULL, f4 = 1, f8 = 2, n = 0, n2 = NULL, c = 'zz', vc = NULL, \
         ts = NULL, tz = NULL, d = NULL, iv = NULL, j = NULL, jb = NULL, arr = NULL, tarr = NULL, \
         m = 'sad', p = 1, b4 = NULL, ip = NULL, mo = NULL, x = NULL, ok = NULL, r = NULL, \
         \"Odd \"\"Name\" = 'plain'",
    )
    .await;
);

live_test!(generated_and_identity_columns_come_back, h,
    h.exec("CREATE TABLE {s}.auto (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, \
            seq int GENERATED BY DEFAULT AS IDENTITY, label text, \
            shout text GENERATED ALWAYS AS (upper(label)) STORED)").await;
    h.exec("INSERT INTO {s}.auto (label) VALUES ('a'), ('b'), (NULL)").await;
    h.round_trip("auto", "DELETE FROM {s}.auto WHERE id < 3").await;
    h.round_trip("auto", "UPDATE {s}.auto SET label = 'c' WHERE id < 3").await;
    // The sequence goes on after the restored rows.
    h.exec("INSERT INTO {s}.auto (label) VALUES ('next')").await;
    assert_eq!(h.text("SELECT max(id)::text FROM {s}.auto").await.as_deref(), Some("4"));
);

live_test!(partitions_and_rows_that_refer_to_each_other_come_back, h,
    for sql in [
        "CREATE TABLE {s}.parts (id int, region text, note text, PRIMARY KEY (id, region)) \
         PARTITION BY LIST (region)",
        "CREATE TABLE {s}.parts_fr PARTITION OF {s}.parts FOR VALUES IN ('FR')",
        "CREATE TABLE {s}.parts_de PARTITION OF {s}.parts FOR VALUES IN ('DE')",
        "INSERT INTO {s}.parts VALUES (1, 'FR', 'a'), (2, 'DE', 'b'), (3, 'DE', 'c')",
        "CREATE TABLE {s}.tree (id int PRIMARY KEY, parent int REFERENCES {s}.tree)",
        "INSERT INTO {s}.tree VALUES (1, NULL), (2, 1), (3, 2)",
    ] {
        h.exec(sql).await;
    }
    h.round_trip("parts", "UPDATE {s}.parts SET note = 'x' WHERE id > 1").await;
    h.round_trip("parts", "DELETE FROM {s}.parts").await;
    h.round_trip("tree", "DELETE FROM {s}.tree").await;
);

live_test!(a_write_answers_the_same_with_and_without_capture, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    for sql in [
        "ALTER TABLE {s}.customers ADD CHECK (country <> 'XX')",
        "CREATE TABLE {s}.orders (id int PRIMARY KEY, customer int REFERENCES {s}.customers)",
        "INSERT INTO {s}.orders VALUES (1, 1)",
        "CREATE TABLE {s}.late (id int PRIMARY KEY, a int UNIQUE DEFERRABLE INITIALLY DEFERRED)",
        "INSERT INTO {s}.late VALUES (1, 1), (2, 2)",
    ] {
        h.exec(sql).await;
    }
    for sql in [
        FR_TO_DE,
        "DELETE FROM {s}.customers WHERE id = 5",
        "DELETE FROM {s}.customers WHERE id = 999",
        "INSERT INTO {s}.customers (id) VALUES (100) RETURNING id, country",
    ] {
        let mut results = Vec::new();
        for capture in [false, true] {
            h.exec("DROP TABLE IF EXISTS {s}.saved").await;
            h.exec("CREATE TABLE {s}.saved AS TABLE {s}.customers").await;
            let result = h.write_as(&h.params, sql, capture).await.unwrap().result;
            results.push((result.columns, result.rows, result.affected_rows, result.truncated));
            h.exec("DELETE FROM {s}.orders").await;
            h.exec("DELETE FROM {s}.customers").await;
            h.exec("INSERT INTO {s}.customers TABLE {s}.saved").await;
            h.exec("INSERT INTO {s}.orders VALUES (1, 1)").await;
        }
        assert_eq!(results[0], results[1], "{sql}");
    }
    let before = (h.digest("customers").await, h.digest("late").await);
    for sql in [
        "UPDATE {s}.customers SET email = 'same' WHERE id < 3",
        "UPDATE {s}.customers SET country = 'XX'",
        "UPDATE {s}.customers SET nope = 1",
        "UPDATE {s}.customers SET name = 1 / 0 WHERE id = 1",
        "DELETE FROM {s}.customers WHERE id = 1",
        "DELETE FROM {s}.nope",
        // Fails during the commit.
        "UPDATE {s}.late SET a = 3",
    ] {
        let plain = h.write_as(&h.params, sql, false).await.unwrap_err();
        let captured = h.write_as(&h.params, sql, true).await.unwrap_err();
        assert_eq!(plain, captured, "{sql}");
    }
    assert_eq!((h.digest("customers").await, h.digest("late").await), before);
);

live_test!(a_later_edit_stops_the_whole_undo, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    let captured = h.captured(FR_TO_DE).await;
    h.exec("UPDATE {s}.customers SET name = 'edited' WHERE id = 4").await;
    h.exec("DELETE FROM {s}.customers WHERE id = 7").await;
    let changed = h.digest("customers").await;
    assert_eq!(h.conflicts(&captured).await, ["id = 4", "id = 7"]);
    assert_eq!(h.digest("customers").await, changed);
);

live_test!(a_deleted_row_does_not_replace_one_that_took_its_place, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    let captured = h.captured(DELETE_FR).await;
    // The same key, and another key with a value that must be unique.
    h.exec("INSERT INTO {s}.customers VALUES (2, 'new', 'IT', 'new@example.com')").await;
    h.exec("INSERT INTO {s}.customers VALUES (99, 'other', 'IT', 'c5@example.com')").await;
    let changed = h.digest("customers").await;
    assert_eq!(h.conflicts(&captured).await, ["id = 2", "id = 5"]);
    assert_eq!(h.digest("customers").await, changed);
);

live_test!(an_edit_that_is_still_open_is_waited_for, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    let captured = h.captured(FR_TO_DE).await;
    h.other("UPDATE {s}.customers SET country = 'IT' WHERE id = 3").await;
    let (outcome, ()) = tokio::join!(h.undo(&captured), async {
        h.someone_waits().await;
        h.driver.commit_session(&h.schema).await.unwrap();
    });
    assert_eq!(
        outcome.unwrap(),
        UndoOutcome::Conflict { keys: vec!["id = 3".to_string()], total: 1 }
    );

    h.exec("UPDATE {s}.customers SET country = 'DE' WHERE id = 3").await;
    h.other("UPDATE {s}.customers SET country = 'IT' WHERE id = 3").await;
    let (outcome, ()) = tokio::join!(h.undo(&captured), async {
        h.someone_waits().await;
        h.driver.rollback_session(&h.schema).await.unwrap();
    });
    assert_eq!(outcome.unwrap(), UndoOutcome::Undone { rows: 13 });
);

live_test!(a_match_added_during_the_write_is_committed_without_undo, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    // The capture waits for customer 3 and cannot see customer 50 yet; the
    // write that follows it can.
    h.other("UPDATE {s}.customers SET name = 'edited' WHERE id = 3").await;
    h.other("INSERT INTO {s}.customers VALUES (50, 'late', 'FR', NULL)").await;
    let (written, ()) = tokio::join!(h.write(FR_TO_DE), async {
        h.someone_waits().await;
        h.driver.commit_session(&h.schema).await.unwrap();
    });
    assert_eq!(written.result.affected_rows, 14);
    assert_eq!(written.undo.unwrap_err(), NoUndo::MoreRowsChanged);
    let left = h.text("SELECT count(*)::text FROM {s}.customers WHERE country = 'FR'").await;
    assert_eq!(left.as_deref(), Some("0"));
);

live_test!(a_row_locked_for_longer_than_the_capture_waits_is_written_once, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    h.other("UPDATE {s}.customers SET email = 'edited' WHERE id = 3").await;
    // The read before the write gives up after 15 seconds. Its transaction has
    // to be gone by then, or the write would wait for a lock of its own.
    let sql = "UPDATE {s}.customers SET name = name || '!' WHERE id <= 3";
    let both = async {
        tokio::join!(h.write(sql), async {
            tokio::time::sleep(Duration::from_secs(18)).await;
            h.someone_waits().await;
            h.driver.commit_session(&h.schema).await.unwrap();
        })
    };
    let (written, ()) = tokio::time::timeout(Duration::from_secs(60), both)
        .await
        .expect("the write must not wait for its own capture");
    assert_eq!(written.result.affected_rows, 3);
    assert_eq!(written.undo.unwrap_err(), NoUndo::CaptureFailed);
    let names = h.text("SELECT string_agg(name, ',' ORDER BY id) FROM {s}.customers WHERE id <= 3").await;
    assert_eq!(names.as_deref(), Some("customer 1!,customer 2!,customer 3!"));
);

live_test!(a_write_that_cannot_be_undone_says_why_and_still_runs, h,
    for sql in [
        "CREATE FUNCTION {s}.noop() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
        "CREATE TABLE {s}.triggered (id int PRIMARY KEY, a int)",
        "CREATE TRIGGER t AFTER UPDATE ON {s}.triggered FOR EACH ROW EXECUTE FUNCTION {s}.noop()",
        "CREATE TABLE {s}.split (id int PRIMARY KEY, a int) PARTITION BY RANGE (id)",
        "CREATE TABLE {s}.split_low PARTITION OF {s}.split FOR VALUES FROM (0) TO (10)",
        "CREATE TRIGGER t AFTER UPDATE ON {s}.split FOR EACH ROW EXECUTE FUNCTION {s}.noop()",
        "INSERT INTO {s}.split VALUES (1, 1)",
        "CREATE TABLE {s}.ruled (id int PRIMARY KEY, a int)",
        "CREATE RULE r AS ON DELETE TO {s}.ruled DO ALSO NOTIFY undo_test",
        "CREATE TABLE {s}.parent (id int PRIMARY KEY, a int UNIQUE, b int)",
        "CREATE TABLE {s}.child (id int PRIMARY KEY, \
         parent int REFERENCES {s}.parent ON DELETE SET NULL, \
         a int REFERENCES {s}.parent (a) ON UPDATE CASCADE)",
        "CREATE TABLE {s}.keyless (id int, a int)",
        "CREATE TABLE {s}.late_key (id int PRIMARY KEY DEFERRABLE, a int)",
        "CREATE TABLE {s}.base (id int PRIMARY KEY, a int)",
        "CREATE TABLE {s}.derived () INHERITS ({s}.base)",
        "CREATE TABLE {s}.plain (id int PRIMARY KEY, a int, blob bytea)",
        "CREATE VIEW {s}.viewed AS SELECT * FROM {s}.plain",
        "INSERT INTO {s}.triggered VALUES (1, 1)",
        "INSERT INTO {s}.ruled VALUES (1, 1)",
        "INSERT INTO {s}.parent VALUES (1, 1, 1)",
        "INSERT INTO {s}.child VALUES (1, 1, NULL)",
        "INSERT INTO {s}.keyless VALUES (1, 1)",
        "INSERT INTO {s}.late_key VALUES (1, 1)",
        "INSERT INTO {s}.base VALUES (1, 1)",
        "INSERT INTO {s}.plain VALUES (1, 1, NULL)",
    ] {
        h.exec(sql).await;
    }
    for (sql, reason) in [
        ("UPDATE {s}.triggered SET a = 2", NoUndo::Triggers),
        ("DELETE FROM {s}.ruled", NoUndo::Rules),
        // The partition runs the trigger of its parent, also when named itself.
        ("UPDATE {s}.split SET a = 2", NoUndo::Triggers),
        ("UPDATE {s}.split_low SET a = 3", NoUndo::Triggers),
        ("UPDATE {s}.parent SET a = 2", NoUndo::Cascade),
        ("DELETE FROM {s}.parent", NoUndo::Cascade),
        ("UPDATE {s}.keyless SET a = 2", NoUndo::NoPrimaryKey),
        ("UPDATE {s}.late_key SET a = 2", NoUndo::NoPrimaryKey),
        ("UPDATE {s}.base SET a = 2", NoUndo::UnsupportedTable),
        ("UPDATE {s}.viewed SET a = 2", NoUndo::UnsupportedTable),
        ("UPDATE {s}.plain SET id = 2", NoUndo::KeyChanged),
        ("DELETE FROM {s}.plain WHERE a > 100", NoUndo::NoRows),
        ("UPDATE {s}.plain SET a = (SELECT 3)", NoUndo::UnsupportedStatement),
        ("INSERT INTO {s}.plain VALUES (3, 3)", NoUndo::UnsupportedStatement),
    ] {
        let written = h.write(sql).await;
        assert_eq!(written.undo.unwrap_err(), reason, "{sql}");
        let rows = if reason == NoUndo::NoRows { 0 } else { 1 };
        let affected = written.result.affected_rows;
        assert!(affected == rows || sql.contains("SELECT"), "{sql}: {affected}");
    }
    // Only the columns a foreign key passes on are in the way.
    h.exec("INSERT INTO {s}.parent VALUES (5, 5, 5)").await;
    h.round_trip("parent", "UPDATE {s}.parent SET b = 6").await;

    // 3 MB are 6 MB as text, over the cap.
    h.exec("INSERT INTO {s}.plain VALUES (9, 9, decode(repeat('00', 3000000), 'hex'))").await;
    assert_eq!(h.reason("DELETE FROM {s}.plain WHERE id = 9").await, NoUndo::TooLarge);
    h.exec("INSERT INTO {s}.plain SELECT g, 0 FROM generate_series(100, 10100) g").await;
    assert_eq!(h.reason("DELETE FROM {s}.plain WHERE id >= 100").await, NoUndo::TooLarge);
    h.exec("INSERT INTO {s}.plain SELECT g, 0 FROM generate_series(101, 10100) g").await;
    h.round_trip("plain", "DELETE FROM {s}.plain WHERE id >= 100").await;
);

live_test!(a_login_with_fewer_rights_or_other_settings_still_writes, h,
    let role = h.role(&[
        "CREATE TABLE {s}.t (id int PRIMARY KEY, a int, owner text)",
        "INSERT INTO {s}.t SELECT g, g, CASE WHEN g < 5 THEN 'me' ELSE 'you' END \
         FROM generate_series(1, 9) g",
        "GRANT SELECT, DELETE ON {s}.t TO {s}",
    ]).await;
    // Locking the rows needs a right that the DELETE does not.
    let written = h.write_as(&role, "DELETE FROM {s}.t WHERE id = 9", true).await.unwrap();
    assert_eq!(written.result.affected_rows, 1);
    assert_eq!(written.undo.unwrap_err(), NoUndo::CaptureFailed);

    h.exec("GRANT UPDATE ON {s}.t TO {s}").await;
    let written = h.write_as(&role, "DELETE FROM {s}.t WHERE id = 8", true).await.unwrap();
    let captured = written.undo.unwrap();
    // The undo runs with the rights of now, and this login may not insert.
    let error = restore(h.driver.as_ref(), &role, &captured).await.unwrap_err();
    assert!(error.message.contains("permission denied"), "{error:?}");
    assert!(!error.uncertain);

    for sql in [
        "ALTER TABLE {s}.t ENABLE ROW LEVEL SECURITY",
        "CREATE POLICY mine ON {s}.t USING (owner = 'me')",
    ] {
        h.exec(sql).await;
    }
    let written = h.write_as(&role, "UPDATE {s}.t SET a = 0", true).await.unwrap();
    assert_eq!(written.result.affected_rows, 4);
    assert_eq!(written.undo.unwrap_err(), NoUndo::RowSecurity);
);

live_test!(settings_that_would_lose_precision_are_not_captured, h,
    let role = h.role(&[
        "CREATE TABLE {s}.t (id int PRIMARY KEY, a float8)",
        "INSERT INTO {s}.t VALUES (1, 0.1)",
        "GRANT ALL ON {s}.t TO {s}",
        "ALTER ROLE {s} SET extra_float_digits = 0",
    ]).await;
    let written = h.write_as(&role, "UPDATE {s}.t SET a = 1", true).await.unwrap();
    assert_eq!(written.undo.unwrap_err(), NoUndo::SessionSettings);
);

live_test!(an_undo_notices_a_table_that_changed, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    let captured = h.captured(DELETE_FR).await;
    h.exec("CREATE TABLE {s}.child (id int REFERENCES {s}.customers ON DELETE CASCADE)").await;
    assert_eq!(
        h.undo(&captured).await.unwrap(),
        UndoOutcome::Refused { reason: NoUndo::Cascade }
    );
    h.exec("DROP TABLE {s}.child").await;
    h.exec("ALTER TABLE {s}.customers ADD COLUMN added int").await;
    let refused = UndoOutcome::Refused { reason: NoUndo::TableChanged };
    assert_eq!(h.undo(&captured).await.unwrap(), refused);
    // The same name, another table.
    h.exec("DROP TABLE {s}.customers").await;
    h.exec(CUSTOMERS[0]).await;
    assert_eq!(h.undo(&captured).await.unwrap(), refused);
);

live_test!(a_missing_parent_row_fails_the_undo_and_restores_nothing, h,
    for sql in [
        "CREATE TABLE {s}.parent (id int PRIMARY KEY)",
        "CREATE TABLE {s}.child (id int PRIMARY KEY, \
         parent int REFERENCES {s}.parent DEFERRABLE INITIALLY DEFERRED)",
        "INSERT INTO {s}.parent VALUES (1), (2)",
        "INSERT INTO {s}.child VALUES (1, 1), (2, 2)",
    ] {
        h.exec(sql).await;
    }
    let captured = h.captured("DELETE FROM {s}.child").await;
    h.exec("DELETE FROM {s}.parent WHERE id = 2").await;
    let error = h.undo(&captured).await.unwrap_err();
    // A deferred constraint is checked before the commit, so this is certain.
    assert!(!error.uncertain, "{error:?}");
    assert!(error.message.contains("foreign key"), "{error:?}");
    let rows = h.text("SELECT count(*)::text FROM {s}.child").await;
    assert_eq!(rows.as_deref(), Some("0"));
);

// The whole way: `tabularis --mcp` runs the write and exits, then the app
// undoes it from the log, from two windows at once.
live_test!(the_capture_takes_the_lock_of_the_statement_itself, h,
    h.exec("CREATE TABLE {s}.par (id int PRIMARY KEY, email text UNIQUE, note text)").await;
    h.exec("CREATE TABLE {s}.kid (id int PRIMARY KEY, par int REFERENCES {s}.par)").await;
    h.exec("INSERT INTO {s}.par VALUES (1, 'a', NULL)").await;
    // An application adds a child and then changes the parent. With a weaker
    // lock taken first, the write and the application wait for each other.
    h.other("INSERT INTO {s}.kid VALUES (1, 1)").await;
    let (captured, ()) = tokio::join!(
        h.captured("UPDATE {s}.par SET email = 'b' WHERE id = 1"),
        async {
            h.someone_waits().await;
            h.other("UPDATE {s}.par SET note = 'app' WHERE id = 1").await;
            h.driver.commit_session(&h.schema).await.unwrap();
        }
    );
    // The same against an undo, which then finds the row changed.
    h.other("INSERT INTO {s}.kid VALUES (2, 1)").await;
    let (outcome, ()) = tokio::join!(h.undo(&captured), async {
        h.someone_waits().await;
        h.other("UPDATE {s}.par SET note = 'again' WHERE id = 1").await;
        h.driver.commit_session(&h.schema).await.unwrap();
    });
    let keys = vec!["id = 1".to_string()];
    assert_eq!(outcome.unwrap(), UndoOutcome::Conflict { keys, total: 1 });
    let row = h.text("SELECT email || ' ' || note FROM {s}.par").await;
    assert_eq!(row.as_deref(), Some("b again"));
);

live_test!(a_filter_on_a_system_column_matches_the_same_rows, h,
    h.exec("CREATE TABLE {s}.x (id int PRIMARY KEY, a int)").await;
    h.exec("INSERT INTO {s}.x VALUES (1, 1), (2, 1)").await;
    let written = h.write("UPDATE {s}.x SET a = 2 WHERE xmax = 0").await;
    assert_eq!(written.result.affected_rows, 2);
    assert_eq!(written.undo.unwrap_err(), NoUndo::SystemColumn);
);

live_test!(constraints_that_an_undo_cannot_satisfy_are_refused, h,
    for sql in [
        "CREATE TABLE {s}.late_unique (id int PRIMARY KEY, a int UNIQUE DEFERRABLE)",
        "INSERT INTO {s}.late_unique VALUES (1, 1), (2, 2)",
        "CREATE TABLE {s}.late_exclude (id int PRIMARY KEY, a int4range, \
         EXCLUDE USING gist (a WITH &&) DEFERRABLE)",
        "INSERT INTO {s}.late_exclude VALUES (1, '[1,2)')",
        "CREATE TABLE {s}.list (id int PRIMARY KEY, owner int, pos int, UNIQUE (owner, pos))",
        "INSERT INTO {s}.list SELECT g, g / 4, g + 1 FROM generate_series(1, 5) g",
    ] {
        h.exec(sql).await;
    }
    let deferrable = NoUndo::DeferrableUnique;
    // An update checks these at the end of the statement, so it is fine.
    h.round_trip("late_unique", "UPDATE {s}.late_unique SET a = a + 1").await;
    assert_eq!(h.reason("DELETE FROM {s}.late_unique").await, deferrable);
    assert_eq!(h.reason("DELETE FROM {s}.late_exclude").await, deferrable);

    // Moving into each other's positions cannot be put back, moving to free
    // ones can.
    assert_eq!(h.reason("UPDATE {s}.list SET pos = pos - 1").await, NoUndo::UniqueMoved);
    h.round_trip("list", "UPDATE {s}.list SET pos = pos + 100").await;
    h.round_trip("list", "UPDATE {s}.list SET owner = 9 WHERE id = 2").await;
);

live_test!(a_unique_value_that_another_row_took_is_a_conflict, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    let captured = h.captured("UPDATE {s}.customers SET email = NULL WHERE id <= 2").await;
    h.exec("INSERT INTO {s}.customers VALUES (50, 'late', 'FR', 'c2@example.com')").await;
    assert_eq!(h.conflicts(&captured).await, ["id = 50"]);
    h.exec("DELETE FROM {s}.customers WHERE id = 50").await;
    assert_eq!(h.undo(&captured).await.unwrap(), UndoOutcome::Undone { rows: 2 });
);

live_test!(a_name_the_parser_reads_differently_is_not_captured, h,
    h.exec("CREATE TABLE {s}.n (id int PRIMARY KEY, Änderung text)").await;
    h.exec("INSERT INTO {s}.n VALUES (1, 'a')").await;
    let sql = "UPDATE {s}.n SET Änderung = 'b' WHERE id = 1";
    assert_eq!(h.reason(sql).await, NoUndo::UnknownColumn);
    assert_eq!(h.text("SELECT Änderung FROM {s}.n").await.as_deref(), Some("b"));
    h.round_trip("n", "UPDATE {s}.n SET \"Änderung\" = 'c'").await;
);

live_test!(a_write_of_the_mcp_server_is_undone_once_from_the_app, h,
    for sql in CUSTOMERS {
        h.exec(sql).await;
    }
    let before = h.digest("customers").await;
    let storage = h.scratch.path();
    let connection = |database: String| json!([{
        "id": "live", "name": "Live",
        "params": {
            "driver": "postgresql", "host": h.params.host, "port": h.params.port,
            "username": h.params.username, "password": h.params.password,
            "database": database, "ssl_mode": "disable",
            "mcp_approval_mode": "off"
        }
    }]);
    std::fs::write(storage.join("connections.json"), connection(env("DATABASE", "testdb")).to_string())
        .unwrap();
    std::fs::write(
        storage.join("config.json"),
        json!({"activeExternalDrivers": ["postgresql"]}).to_string(),
    )
    .unwrap();
    let data = storage.join("xdg");
    copy_plugin_into(&data.join("tabularis/plugins/drivers/postgresql"));

    let sql = h.sql(FR_TO_DE);
    let answer = tokio::task::spawn_blocking({
        let storage = storage.to_path_buf();
        move || mcp_run_query(&storage, &data, "live", &sql)
    })
    .await
    .unwrap();
    assert!(answer["error"].is_null(), "{answer}");
    assert_ne!(h.digest("customers").await, before);

    let state = ApplicationState::default();
    let activity = || async {
        let command = AiCommand::GetActivity { filter: None };
        let events = ai::execute(&h.runtime, &state, None, command).await.unwrap();
        events.as_array().unwrap().clone()
    };
    let write = activity().await.pop().expect("the write is logged");
    assert_eq!(write["undo"], json!({"available": true}), "{write}");
    let event_id = write["id"].as_str().unwrap().to_string();
    // The rows are in a file of their own, not in the log that is exported.
    let log = std::fs::read_to_string(storage.join("ai_activity.jsonl")).unwrap();
    assert!(!log.contains("c7@example.com"));

    // The undo goes to the database of the write, not to a new default.
    std::fs::write(storage.join("connections.json"), connection("postgres".into()).to_string())
        .unwrap();
    let other_window = ApplicationState::default();
    let undo = |state| {
        let event_id = event_id.clone();
        ai::execute(&h.runtime, state, None, AiCommand::UndoWrite { event_id })
    };
    let (first, second) = tokio::join!(undo(&state), undo(&other_window));
    let outcomes = [first.unwrap(), second.unwrap()];
    let count = |status: &str| outcomes.iter().filter(|o| o["status"] == status).count();
    assert_eq!((count("undone"), count("refused")), (1, 1), "{outcomes:?}");
    assert_eq!(h.digest("customers").await, before);

    let events = activity().await;
    let undone = events.last().unwrap();
    assert_eq!(undone["tool"], "undo_write");
    assert_eq!(undone["undoOf"], event_id.as_str());
    assert_eq!(undone["rows"], 13);
);

fn mcp_run_query(storage: &Path, data: &Path, connection: &str, sql: &str) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_tabularis"))
        .arg("--mcp")
        .env("HOME", storage)
        .env("TABULARIS_DATA_DIR", storage)
        .env("XDG_DATA_HOME", data)
        .env("TABULARIS_DISABLE_PLUGIN_AUTO_INSTALL", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut answers = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut request = |method: &str, params: Value| -> Value {
        let request = json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
        writeln!(stdin, "{request}").unwrap();
        serde_json::from_str(&answers.next().unwrap().unwrap()).unwrap()
    };
    request("initialize", json!({}));
    let answer = request(
        "tools/call",
        json!({"name": "run_query", "arguments": {"connection_id": connection, "query": sql}}),
    );
    drop(stdin);
    child.wait().unwrap();
    answer
}
