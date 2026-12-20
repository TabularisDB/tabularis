//! Opt-in end-to-end coverage of table copy through the real PostgreSQL plugin
//! (a release with `table_copy`), against a disposable local PostgreSQL.
//!
//! Run with:
//! `TABULARIS_TEST_PG_PLUGIN_DIR=<dir holding .tabularium and the plugin binary> \
//!  cargo test --test postgres_plugin_table_copy -- --ignored --nocapture`
//! Optional: TABULARIS_TEST_PG_HOST (127.0.0.1), _PORT (54320), _USER (postgres),
//! _PASSWORD (password), _DATABASE (testdb). The role must be able to create
//! schemas. Each run creates two UUID-named schemas and drops only those.
//! Needs `psql` reachable as `podman exec pg-tabularis-test psql` or on PATH;
//! set TABULARIS_TEST_PSQL to a full command prefix to override.

use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use tabularis_lib::application::database_transfers::DumpCancellationState;
use tabularis_lib::application::table_row_transfers::{
    get_capabilities, plan, run, TransferStatus,
};
use tabularis_lib::models::{
    ConnectionParams, ConnectionsFile, DatabaseSelection, SavedConnection,
};
use tabularis_lib::runtime::bootstrap::{
    bootstrap_application, install_process_prerequisites, BootstrapOptions,
};
use tabularis_lib::runtime::events::NoopRuntimeEvents;
use tabularis_lib::runtime::paths::FixedRuntimePaths;
use tabularis_lib::runtime::RuntimeContext;
use tabularis_lib::table_transfer::{
    ColumnMappingRequest, ConflictMode, TableSelection, TableTransferRequest,
};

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

fn saved(id: &str, params: ConnectionParams) -> SavedConnection {
    SavedConnection {
        managed_by: None,
        id: id.to_string(),
        name: id.to_string(),
        params,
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

fn request(
    source: &str,
    target: &str,
    source_schema: &str,
    target_schema: &str,
    table: &str,
    conflict: ConflictMode,
) -> TableTransferRequest {
    TableTransferRequest {
        source_connection_id: source.to_string(),
        source_database: None,
        source_schema: Some(source_schema.to_string()),
        target_connection_id: target.to_string(),
        target_database: None,
        target_schema: Some(target_schema.to_string()),
        tables: vec![TableSelection {
            source_table: table.to_string(),
            target_table: table.to_string(),
            columns: Vec::<ColumnMappingRequest>::new(),
        }],
        conflict,
        batch_rows: Some(7),
        transfer_id: Some(format!("e2e-{}", uuid::Uuid::new_v4())),
    }
}

const COLUMNS: &str = "id bigint primary key, flag boolean, small smallint, big bigint, \
    r4 real, r8 double precision, n numeric(30,10), v varchar(40), t text, u uuid, \
    j jsonb, d date, tm time(3), ts timestamp(6), tz timestamptz, b bytea";

const SEED: &str = "INSERT INTO {s}.items SELECT i, i % 2 = 0, (i % 100)::smallint, \
    i::bigint * 1000000000, i / 8.0, i / 3.0, (i || '.1234567891')::numeric(30,10), 'v' || i, \
    CASE WHEN i % 5 = 0 THEN NULL ELSE 'text ''quoted'' ' || i END, \
    gen_random_uuid(), jsonb_build_object('i', i, 'a', jsonb_build_array(1, 2)), \
    date '2024-01-01' + i, time '01:02:03.123' + (i || ' minutes')::interval, \
    timestamp '2024-01-02 03:04:05.123456' + (i || ' seconds')::interval, \
    timestamptz '2024-01-02 03:04:05.123456+00' + (i || ' hours')::interval, \
    decode(lpad(to_hex(i), 4, '0'), 'hex') \
    FROM generate_series(1, 30) i";

/// The driver registry is process-wide, so the two tests must not overlap;
/// each one starts by stopping any plugin the other left registered.
static REGISTRY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Drops the schemas even when an assertion panics.
struct DropSchemas(Vec<String>);

impl Drop for DropSchemas {
    fn drop(&mut self) {
        for schema in &self.0 {
            let _ = std::panic::catch_unwind(|| {
                psql(&format!("DROP SCHEMA IF EXISTS {schema} CASCADE"))
            });
        }
    }
}

const WIDE_SEED: &str = "INSERT INTO {s}.wide SELECT i, decode(repeat('ab', 100000), 'hex') \
    FROM generate_series(1, 400) i";

const DIGEST: &str = "SELECT md5(string_agg(x::text, '|' ORDER BY id)) FROM {s}.items x";

#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn copies_a_table_between_postgres_connections_and_into_sqlite_through_the_plugin() {
    let _serial = REGISTRY_LOCK.lock().await;
    // A plugin left registered by the other test belongs to a finished runtime.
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
    let sqlite_file = dir.path().join("target.db");
    std::fs::File::create(&sqlite_file).unwrap();
    tabularis_lib::persistence::save_connections_file(
        &runtime.paths.connections_file(),
        &ConnectionsFile {
            connections: vec![
                saved("pg", pg_params()),
                saved(
                    "lite",
                    ConnectionParams {
                        driver: "sqlite".to_string(),
                        database: DatabaseSelection::Single(sqlite_file.to_string_lossy().into()),
                        ..Default::default()
                    },
                ),
            ],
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

    let capabilities = get_capabilities().await;
    assert!(
        capabilities
            .pairs
            .iter()
            .any(|p| p.source == "postgresql" && p.target == "postgresql"),
        "the plugin must advertise table_copy: {:?}",
        capabilities.pairs
    );
    assert!(capabilities
        .pairs
        .iter()
        .any(|p| p.source == "postgresql" && p.target == "sqlite"));

    let tag = uuid::Uuid::new_v4().simple().to_string();
    let (src, dst) = (format!("xs_{tag}"), format!("xd_{tag}"));
    let _cleanup = DropSchemas(vec![src.clone(), dst.clone()]);
    for schema in [&src, &dst] {
        psql(&format!(
            "CREATE SCHEMA {schema}; CREATE TABLE {schema}.items ({COLUMNS})"
        ));
    }
    psql(&SEED.replace("{s}", &src));
    let state = DumpCancellationState::default();

    {
        // Plan is clean for identical tables.
        let planned = plan(
            &runtime,
            None,
            request("pg", "pg", &src, &dst, "items", ConflictMode::Fail),
        )
        .await
        .unwrap();
        assert!(
            !planned.blocking,
            "{:?} {:?}",
            planned.issues, planned.tables
        );

        // PG -> PG, then compare every column through the server.
        let result = run(
            &runtime,
            &state,
            None,
            request("pg", "pg", &src, &dst, "items", ConflictMode::Fail),
        )
        .await
        .unwrap();
        let table = &result.tables[0];
        assert_eq!(table.error, None);
        assert_eq!(result.status, TransferStatus::Completed);
        assert_eq!((table.rows_read, table.rows_written), (30, 30));
        assert_eq!(
            psql(&DIGEST.replace("{s}", &dst)),
            psql(&DIGEST.replace("{s}", &src)),
            "every value must arrive exactly"
        );

        // Skip mode over the same rows writes nothing and reports them skipped.
        let again = run(
            &runtime,
            &state,
            None,
            request("pg", "pg", &src, &dst, "items", ConflictMode::Skip),
        )
        .await
        .unwrap();
        let table = &again.tables[0];
        assert_eq!(table.error, None);
        assert_eq!((table.rows_written, table.rows_skipped), (0, 30));

        // Fail mode over the same rows stops and leaves the target as it was.
        let failed = run(
            &runtime,
            &state,
            None,
            request("pg", "pg", &src, &dst, "items", ConflictMode::Fail),
        )
        .await
        .unwrap();
        assert_eq!(failed.tables[0].status, TransferStatus::Failed);
        assert_eq!(psql(&format!("SELECT count(*) FROM {dst}.items")), "30");

        // The source cannot be written into itself, even by another connection id.
        let same = plan(
            &runtime,
            None,
            request("pg", "pg", &src, &src, "items", ConflictMode::Fail),
        )
        .await
        .unwrap();
        assert!(same.blocking);
    }

    // PG -> SQLite: values arrive exactly in a table with compatible types.
    let pool = tabularis_lib::pool_manager::get_sqlite_pool(&ConnectionParams {
        driver: "sqlite".to_string(),
        database: DatabaseSelection::Single(sqlite_file.to_string_lossy().into()),
        ..Default::default()
    })
    .await
    .unwrap();
    sqlx::query(
        "CREATE TABLE items (id INTEGER PRIMARY KEY, flag BOOLEAN, small INTEGER, big INTEGER, \
         r4 REAL, r8 REAL, n NUMERIC, v TEXT, t TEXT, u TEXT, j JSON, d DATE, tm TIME, \
         ts DATETIME, tz DATETIME, b BLOB)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let to_sqlite = run(
        &runtime,
        &state,
        None,
        request("pg", "lite", &src, "", "items", ConflictMode::Fail),
    )
    .await
    .unwrap();
    let table = &to_sqlite.tables[0];
    assert_eq!(table.error, None, "{table:?}");
    assert_eq!((table.rows_read, table.rows_written), (30, 30));
    let (count, bytes, tz): (i64, Vec<u8>, String) =
        sqlx::query_as("SELECT count(*), (SELECT b FROM items WHERE id = 30), (SELECT tz FROM items WHERE id = 1) FROM items")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(count, 30);
    assert_eq!(bytes, vec![0x00, 0x1e]);
    assert_eq!(
        tz,
        psql(&format!("SELECT tz::text FROM {src}.items WHERE id = 1"))
    );
}

/// Rows of ~100 KB make the plugin cut a page at its response-size budget.
/// A plugin that rewinds one row too far repeats a row after such a page; the
/// copy must then stop loudly rather than write rows twice, and a plugin that
/// rewinds correctly must copy every row exactly once.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn wide_rows_never_arrive_twice() {
    let _serial = REGISTRY_LOCK.lock().await;
    // A plugin left registered by the other test belongs to a finished runtime.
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
            connections: vec![saved("pg", pg_params())],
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
    let (src, dst) = (format!("ws_{tag}"), format!("wd_{tag}"));
    let _cleanup = DropSchemas(vec![src.clone(), dst.clone()]);
    for schema in [&src, &dst] {
        psql(&format!(
            "CREATE SCHEMA {schema}; CREATE TABLE {schema}.wide (id bigint primary key, b bytea)"
        ));
    }
    psql(&WIDE_SEED.replace("{s}", &src));

    let mut wide = request("pg", "pg", &src, &dst, "wide", ConflictMode::Fail);
    wide.batch_rows = Some(500);
    let result = run(&runtime, &DumpCancellationState::default(), None, wide)
        .await
        .unwrap();
    let table = &result.tables[0];
    let copied: i64 = psql(&format!("SELECT count(*) FROM {dst}.wide"))
        .parse()
        .unwrap();
    let distinct: i64 = psql(&format!("SELECT count(DISTINCT id) FROM {dst}.wide"))
        .parse()
        .unwrap();
    assert_eq!(copied, distinct, "a row was written twice: {table:?}");
    println!(
        "wide copy: status={:?} written={} error={:?}",
        table.status, table.rows_written, table.error
    );
    if table.status == TransferStatus::Completed {
        assert_eq!(copied, 400, "{table:?}");
    } else {
        let error = table.error.clone().unwrap_or_default();
        assert!(error.contains("response size limit"), "{error}");
    }
}

/// An identity column that is `BY DEFAULT` accepts the copied value, so a table
/// keyed by one must copy; an `ALWAYS` identity column cannot take a value and
/// is left for the planner to refuse.
#[tokio::test]
#[ignore = "requires TABULARIS_TEST_PG_PLUGIN_DIR and a disposable PostgreSQL"]
async fn a_by_default_identity_key_copies_with_its_values() {
    let _serial = REGISTRY_LOCK.lock().await;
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
            connections: vec![saved("pg", pg_params())],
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
    let (src, dst) = (format!("is_{tag}"), format!("id_{tag}"));
    let _cleanup = DropSchemas(vec![src.clone(), dst.clone()]);
    for schema in [&src, &dst] {
        psql(&format!(
            "CREATE SCHEMA {schema}; CREATE TABLE {schema}.t (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, v text)"
        ));
    }
    psql(&format!(
        "INSERT INTO {src}.t (id, v) SELECT i * 10, 'v' || i FROM generate_series(1, 5) i"
    ));

    let result = plan(
        &runtime,
        None,
        request("pg", "pg", &src, &dst, "t", ConflictMode::Fail),
    )
    .await
    .unwrap();
    assert!(!result.blocking, "{:?} {:?}", result.issues, result.tables);
    let run = run(
        &runtime,
        &DumpCancellationState::default(),
        None,
        request("pg", "pg", &src, &dst, "t", ConflictMode::Fail),
    )
    .await
    .unwrap();
    assert_eq!(run.tables[0].error, None);
    assert_eq!(
        psql(&format!(
            "SELECT string_agg(id::text, ',' ORDER BY id) FROM {dst}.t"
        )),
        "10,20,30,40,50"
    );
}
