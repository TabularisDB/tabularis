//! Opt-in end-to-end coverage of "Dump Database" through the real PostgreSQL
//! plugin (a release with `table_copy`), against a disposable local PostgreSQL:
//! rows dumped and restored must come back as the server printed them, also
//! when the table changes during the dump, and a cancelled dump must not leave
//! a transaction open.
//!
//! Run with the environment of `postgres_plugin_table_copy`:
//! `TABULARIS_TEST_PG_PLUGIN_DIR=<dir holding .tabularium and the plugin binary> \
//!  cargo test --test postgres_plugin_database_dump -- --ignored --nocapture`

use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use tabularis_lib::application::database_transfers::{
    cancel_job, dump_database, import_database, DumpCancellationState, DumpDestination,
    ImportSource, JobKind,
};
use tabularis_lib::dump_commands::DumpOptions;
use tabularis_lib::models::{
    ConnectionParams, ConnectionsFile, DatabaseSelection, SavedConnection,
};
use tabularis_lib::runtime::bootstrap::{
    bootstrap_application, install_process_prerequisites, BootstrapOptions,
};
use tabularis_lib::runtime::events::NoopRuntimeEvents;
use tabularis_lib::runtime::paths::FixedRuntimePaths;
use tabularis_lib::runtime::RuntimeContext;

fn env(name: &str, default: &str) -> String {
    std::env::var(format!("TABULARIS_TEST_PG_{name}")).unwrap_or_else(|_| default.to_string())
}

fn psql(sql: &str) -> String {
    let prefix = std::env::var("TABULARIS_TEST_PSQL")
        .unwrap_or_else(|_| "podman exec pg-tabularis-test psql -U postgres -d testdb".to_string());
    let mut parts = prefix.split_whitespace();
    let output = Command::new(parts.next().unwrap())
        .args(parts)
        .args(["-At", "-F", "|", "-v", "ON_ERROR_STOP=1", "-c", sql])
        .output()
        .expect("run psql");
    assert!(
        output.status.success(),
        "psql failed: {}\nSQL: {sql}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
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

fn connection(id: &str, read_only: bool) -> SavedConnection {
    SavedConnection {
        managed_by: None,
        id: id.to_string(),
        name: id.to_string(),
        params: ConnectionParams {
            driver: "postgresql".to_string(),
            host: Some(env("HOST", "127.0.0.1")),
            port: Some(env("PORT", "54320").parse().unwrap()),
            username: Some(env("USER", "postgres")),
            password: Some(env("PASSWORD", "password")),
            database: DatabaseSelection::Single(env("DATABASE", "testdb")),
            ssl_mode: Some("disable".to_string()),
            read_only,
            ..Default::default()
        },
        plugin_secret_keys: Vec::new(),
        group_id: None,
        sort_order: None,
        detect_json_in_text_columns: None,
        appearance: None,
        tag_ids: None,
        environment: None,
        managed: false,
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

/// The driver registry is process-wide, so the tests must not overlap.
static REGISTRY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// An app with the plugin installed and one schema of its own, dropped even
/// when an assertion panics.
struct App {
    runtime: RuntimeContext,
    dir: tempfile::TempDir,
    schema: String,
    _serial: tokio::sync::MutexGuard<'static, ()>,
}

impl Drop for App {
    fn drop(&mut self) {
        let _ = std::panic::catch_unwind(|| {
            // A failed test can leave the dump holding a lock on its table.
            psql(&format!(
                "SET lock_timeout = '10s'; DROP SCHEMA IF EXISTS {} CASCADE",
                self.schema
            ))
        });
    }
}

impl App {
    async fn start() -> Self {
        let serial = REGISTRY_LOCK.lock().await;
        // A plugin left registered by another test belongs to a finished runtime.
        tabularis_lib::drivers::registry::shutdown_external_drivers().await;
        let dir = tempfile::tempdir().unwrap();
        copy_plugin_into(&dir.path().join("plugins").join("postgresql"));
        let runtime = RuntimeContext::new(
            Arc::new(FixedRuntimePaths::new(
                dir.path().to_path_buf(),
                dir.path().to_path_buf(),
            )),
            Arc::new(NoopRuntimeEvents),
            Arc::new(NoSecrets),
        );
        tabularis_lib::persistence::save_connections_file(
            &runtime.paths.connections_file(),
            &ConnectionsFile {
                connections: vec![connection("pg", false), connection("ro", true)],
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
        let schema = format!("dmp_{}", uuid::Uuid::new_v4().simple());
        psql(&format!("CREATE SCHEMA {schema}"));
        Self {
            runtime,
            dir,
            schema,
            _serial: serial,
        }
    }

    /// `psql` with `{s}` standing for this test's schema.
    fn sql(&self, template: &str) -> String {
        psql(&template.replace("{s}", &self.schema))
    }

    async fn dump(
        &self,
        state: &DumpCancellationState,
        connection: &str,
        tables: &[&str],
        structure: bool,
        path: &Path,
    ) -> Result<(), String> {
        dump_database(
            &self.runtime,
            state,
            None,
            connection.to_string(),
            DumpDestination::ServerPath(path.to_path_buf()),
            DumpOptions {
                format: None,
                structure,
                data: true,
                tables: Some(tables.iter().map(|table| table.to_string()).collect()),
            },
            Some(self.schema.clone()),
            None,
        )
        .await
        .map(|_| ())
    }

    async fn restore(&self, path: &Path) {
        import_database(
            &self.runtime,
            &DumpCancellationState::default(),
            None,
            "pg".to_string(),
            ImportSource::ServerPath(path.to_path_buf()),
            Some(self.schema.clone()),
            None,
            false,
        )
        .await
        .expect("restore");
    }
}

fn without_date(dump: &str) -> Vec<&str> {
    dump.lines()
        .filter(|line| !line.starts_with("-- Date:"))
        .collect()
}

const TABLE: &str = "CREATE TYPE {s}.mood AS ENUM ('sad', 'ok'); \
    CREATE TABLE {s}.vals (id int PRIMARY KEY, b bytea, m money, arr int[], tags text[], \
    tz timestamptz, ts timestamp, tm time, iv interval, n numeric(38,18), f double precision, \
    d date, j jsonb, js json, t text, r tstzrange, e {s}.mood, u uuid, flag boolean, pad char(5), bare bpchar)";

/// Row 1 holds values the display form changes, row 2 is all NULL, row 3 is
/// all empty. The rest fill more than two read pages.
const SEED: &str = "INSERT INTO {s}.vals VALUES \
    (1, decode(repeat('ab', 20000), 'hex'), '12.50', '{1,NULL,3}', '{\"a,b\",\"q\\\"x\",NULL}', \
     '2026-01-01 00:00:00.000001+05:30', '2026-01-01 00:00:00.123456', '23:59:59.999999', \
     '00:00:00.000007', 12345678901234567890.123456789012345678, 'NaN', 'infinity', 'null', \
     '{\"a\":1,\"a\":2}', E'quote '' back\\\\slash\\nsecond line \\U0001F600; --', \
     '[2026-01-01 00:00:00.5+02,)', 'ok', '00000000-0000-0000-0000-000000000001', true, 'ab', 'cd   '); \
    INSERT INTO {s}.vals (id) VALUES (2); \
    INSERT INTO {s}.vals VALUES (3, ''::bytea, 0, '{}', '{}', NULL, NULL, NULL, '0', 0, '-Infinity', \
     '0044-03-15 BC', '\"\"', '[]', '', 'empty', 'sad', NULL, false, '', ''); \
    INSERT INTO {s}.vals (id, t) SELECT i, 'row ' || i FROM generate_series(4, 2503) i";

/// Every column as the server prints it; the long binary value by its digest.
const PRINTED: &str =
    "SELECT id, md5(b), length(b), m, arr, tags, tz, ts, tm, iv, n, f, d, j, js, \
    t, r, e, u, flag, pad, octet_length(bare) FROM {s}.vals WHERE id <= 3 ORDER BY id";
const TOTALS: &str = "SELECT count(*), count(DISTINCT id), sum(id), \
    md5(string_agg(coalesce(t, '~'), ',' ORDER BY id)) FROM {s}.vals";

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn dumped_rows_restore_as_the_server_printed_them() {
    let app = App::start().await;
    app.sql(TABLE);
    app.sql("CREATE TABLE {s}.empty (id int)");
    app.sql(SEED);
    let printed = app.sql(PRINTED);
    let totals = app.sql(TOTALS);

    // Data only: the plugin's table definitions leave parts out, which is not
    // what this test is about.
    let file = app.dir.path().join("dump.sql");
    let state = DumpCancellationState::default();
    app.dump(&state, "pg", &["vals", "empty"], false, &file)
        .await
        .expect("dump");
    let read_only_file = app.dir.path().join("read-only.sql");
    app.dump(&state, "ro", &["vals", "empty"], false, &read_only_file)
        .await
        .expect("dump from a read-only connection");
    let dumped = std::fs::read_to_string(&file).unwrap();
    assert_eq!(
        without_date(&std::fs::read_to_string(&read_only_file).unwrap()),
        without_date(&dumped)
    );

    app.sql("TRUNCATE {s}.vals");
    app.restore(&file).await;

    assert_eq!(app.sql(PRINTED), printed);
    assert_eq!(app.sql(TOTALS), totals);
    assert_eq!(app.sql("SELECT count(*) FROM {s}.empty"), "0");
}

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn structure_and_data_restore_over_the_table_with_quoted_names() {
    let app = App::start().await;
    app.sql(
        r#"CREATE TABLE {s}."Odd ""Table""" ("Select" int PRIMARY KEY, "a ""q""" text, b bytea);
           INSERT INTO {s}."Odd ""Table""" VALUES (1, 'x', '\x00ff'), (2, NULL, NULL)"#,
    );
    let digest = r#"SELECT * FROM {s}."Odd ""Table""" ORDER BY "Select""#;
    let printed = app.sql(digest);

    let file = app.dir.path().join("dump.sql");
    app.dump(
        &DumpCancellationState::default(),
        "pg",
        &[r#"Odd "Table""#],
        true,
        &file,
    )
    .await
    .expect("dump");
    // The restore drops and recreates the table.
    app.sql(r#"DELETE FROM {s}."Odd ""Table""""#);
    app.restore(&file).await;

    assert_eq!(app.sql(digest), printed);
}

/// Pages larger than the plugin's response budget are cut short, and one value
/// is larger than the budget by itself.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn large_binary_values_restore_whole() {
    let app = App::start().await;
    app.sql(
        "CREATE TABLE {s}.wide (id int PRIMARY KEY, b bytea); \
         INSERT INTO {s}.wide SELECT i, decode(repeat(to_char(i % 100, 'FM00'), 100000), 'hex') \
             FROM generate_series(1, 400) i; \
         INSERT INTO {s}.wide VALUES (401, decode(repeat('cd', 9000000), 'hex'))",
    );
    let digest = "SELECT count(*), sum(length(b)), md5(string_agg(md5(b), ',' ORDER BY id)) \
        FROM {s}.wide";
    let printed = app.sql(digest);

    let file = app.dir.path().join("dump.sql");
    app.dump(
        &DumpCancellationState::default(),
        "pg",
        &["wide"],
        false,
        &file,
    )
    .await
    .expect("dump");
    app.sql("TRUNCATE {s}.wide");
    app.restore(&file).await;

    assert_eq!(app.sql(digest), printed);
}

/// Another session updates rows all through the dump, which moves them around
/// the table. Every row must still be dumped exactly once.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn rows_updated_during_the_dump_are_dumped_once() {
    let app = App::start().await;
    app.sql(
        "CREATE TABLE {s}.churn (id int PRIMARY KEY, x int); \
         INSERT INTO {s}.churn SELECT i, 0 FROM generate_series(1, 30000) i",
    );
    let updates = "DO $$ BEGIN FOR i IN 1..300 LOOP \
            UPDATE {s}.churn SET x = x + 1 WHERE id % 97 = i % 97; COMMIT; \
            PERFORM pg_sleep(0.02); END LOOP; END $$"
        .replace("{s}", &app.schema);
    let updater = std::thread::spawn(move || psql(&updates));
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;

    let file = app.dir.path().join("dump.sql");
    app.dump(
        &DumpCancellationState::default(),
        "pg",
        &["churn"],
        false,
        &file,
    )
    .await
    .expect("dump");
    updater.join().unwrap();
    app.sql("TRUNCATE {s}.churn");
    app.restore(&file).await;

    assert_eq!(
        app.sql("SELECT count(*), count(DISTINCT id) FROM {s}.churn"),
        "30000|30000"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_cancelled_dump_closes_its_snapshot() {
    let app = App::start().await;
    app.sql(
        "CREATE TABLE {s}.big (id int, t text); \
         INSERT INTO {s}.big SELECT i, repeat('x', 200) FROM generate_series(1, 400000) i",
    );
    let open = "SELECT count(*) FROM pg_stat_activity \
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND xact_start IS NOT NULL \
        AND backend_type = 'client backend'";
    assert_eq!(app.sql(open), "0");

    let file = app.dir.path().join("dump.sql");
    let state = DumpCancellationState::default();
    let dump = app.dump(&state, "pg", &["big"], false, &file);
    let cancel = async {
        // Cancel once the dump is well into the table.
        let written = || {
            std::fs::read_dir(app.dir.path())
                .unwrap()
                .flatten()
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".tabularis-dump-")
                })
                // Not `entry.metadata()`: Windows lists an open file as empty.
                .filter_map(|entry| std::fs::metadata(entry.path()).ok())
                .map(|metadata| metadata.len())
                .sum::<u64>()
        };
        let started = std::time::Instant::now();
        while written() < 1_000_000 {
            assert!(started.elapsed().as_secs() < 60, "the dump wrote nothing");
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert_eq!(app.sql(open), "1", "the dump reads in one transaction");
        cancel_job(&state, None, JobKind::Dump, "pg").expect("cancel");
    };
    tokio::pin!(dump);
    tokio::select! {
        ended = &mut dump => panic!("the dump ended before it was cancelled: {ended:?}"),
        () = cancel => {}
    }

    dump.await.expect_err("the dump was cancelled");
    assert!(!file.exists());
    for _ in 0..100 {
        if app.sql(open) == "0" {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    panic!("the cancelled dump left its transaction open");
}
