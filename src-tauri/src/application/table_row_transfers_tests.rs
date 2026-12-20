use super::*;

fn state() -> DumpCancellationState {
    DumpCancellationState::default()
}

#[test]
fn cancel_reports_when_nothing_is_running() {
    assert!(cancel(&state(), None, "missing").is_err());
}

#[test]
fn cancel_flags_only_the_matching_transfer() {
    let state = state();
    let mine = Arc::new(AtomicBool::new(false));
    let other = Arc::new(AtomicBool::new(false));
    {
        let mut flags = state.table_transfers.lock().unwrap();
        flags.insert(transfer_key(None, "a"), mine.clone());
        flags.insert(transfer_key(None, "b"), other.clone());
    }
    cancel(&state, None, "a").unwrap();
    assert!(mine.load(Ordering::SeqCst));
    assert!(!other.load(Ordering::SeqCst));
}

#[test]
fn session_cleanup_only_touches_that_sessions_transfers() {
    let state = state();
    let session = Uuid::new_v4();
    let theirs = Arc::new(AtomicBool::new(false));
    let ours = Arc::new(AtomicBool::new(false));
    {
        let mut flags = state.table_transfers.lock().unwrap();
        flags.insert(transfer_key(Some(session), "a"), ours.clone());
        flags.insert(transfer_key(Some(Uuid::new_v4()), "a"), theirs.clone());
    }
    cancel_session_transfers(&state, session);
    assert!(ours.load(Ordering::SeqCst));
    assert!(!theirs.load(Ordering::SeqCst));
}

#[test]
fn dropping_the_registration_cancels_and_unregisters() {
    let state = state();
    let flag = Arc::new(AtomicBool::new(false));
    let key = transfer_key(None, "x");
    state
        .table_transfers
        .lock()
        .unwrap()
        .insert(key.clone(), flag.clone());
    drop(Registration {
        state: state.table_transfers.clone(),
        key,
        flag: flag.clone(),
    });
    assert!(flag.load(Ordering::SeqCst));
    assert!(state.table_transfers.lock().unwrap().is_empty());
}

fn sqlite_params(path: &std::path::Path) -> ConnectionParams {
    ConnectionParams {
        driver: "sqlite".into(),
        database: DatabaseSelection::Single(path.to_string_lossy().into()),
        ..Default::default()
    }
}

async fn sqlite_endpoint(path: &std::path::Path) -> Endpoint {
    std::fs::File::create(path).unwrap();
    let pool = get_sqlite_pool(&sqlite_params(path)).await.unwrap();
    for table in ["a", "b", "dst"] {
        sqlx::query(&format!("CREATE TABLE IF NOT EXISTS {table} (id INTEGER)"))
            .execute(&pool)
            .await
            .unwrap();
    }
    Endpoint {
        driver: "sqlite".into(),
        dialect: TransferDialect::Sqlite,
        params: sqlite_params(path),
        schema: String::new(),
        drv: Arc::new(crate::drivers::sqlite::SqliteDriver::new()),
    }
}

fn pick(source: &str, target: &str) -> TableSelection {
    TableSelection {
        source_table: source.into(),
        target_table: target.into(),
        columns: vec![],
    }
}

#[tokio::test]
async fn targets_differing_only_by_ascii_case_are_duplicates() {
    let dir = tempfile::tempdir().unwrap();
    let source = sqlite_endpoint(&dir.path().join("src.db")).await;
    let target = sqlite_endpoint(&dir.path().join("dst.db")).await;

    let (_, issues) = plan_tables(&source, &target, &[pick("a", "dst"), pick("b", "DST")])
        .await
        .unwrap();

    assert!(issues.iter().any(|i| i.code == "duplicateTargetTable"));
}

#[tokio::test]
async fn distinct_targets_are_not_flagged_as_duplicates() {
    let dir = tempfile::tempdir().unwrap();
    let source = sqlite_endpoint(&dir.path().join("src.db")).await;
    let target = sqlite_endpoint(&dir.path().join("dst.db")).await;

    let (_, issues) = plan_tables(&source, &target, &[pick("a", "dst"), pick("b", "a")])
        .await
        .unwrap();

    assert!(issues.iter().all(|i| i.code != "duplicateTargetTable"));
}

#[tokio::test]
async fn copying_a_table_onto_its_own_case_variant_is_a_self_copy() {
    let dir = tempfile::tempdir().unwrap();
    let endpoint = sqlite_endpoint(&dir.path().join("one.db")).await;

    assert_eq!(
        same_table(&endpoint, &endpoint, &pick("a", "A")).await,
        SameTable::Yes
    );
    assert_eq!(
        same_table(&endpoint, &endpoint, &pick("a", "b")).await,
        SameTable::No
    );
}

struct NoSecrets;

impl crate::runtime::secrets::RuntimeSecrets for NoSecrets {
    fn get(&self, _account: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    fn set(&self, _account: &str, _secret: &str) -> Result<(), String> {
        Ok(())
    }

    fn delete(&self, _account: &str) -> Result<(), String> {
        Ok(())
    }
}

fn runtime(dir: &std::path::Path) -> RuntimeContext {
    RuntimeContext::new(
        Arc::new(crate::runtime::paths::FixedRuntimePaths::new(
            dir.to_path_buf(),
            dir.to_path_buf(),
        )),
        Arc::new(crate::runtime::events::NoopRuntimeEvents),
        Arc::new(NoSecrets),
    )
}

/// Source and target SQLite files, each with an empty `big(id, name)` table;
/// the source gets `rows` rows (`name` is NULL on every 7th).
async fn copy_fixture(dir: &std::path::Path, rows: i64) -> (Endpoint, Endpoint) {
    let source = sqlite_endpoint(&dir.join("src.db")).await;
    let target = sqlite_endpoint(&dir.join("dst.db")).await;
    for endpoint in [&source, &target] {
        let pool = get_sqlite_pool(&endpoint.params).await.unwrap();
        sqlx::query("CREATE TABLE big (id INTEGER PRIMARY KEY, name TEXT)")
            .execute(&pool)
            .await
            .unwrap();
    }
    let pool = get_sqlite_pool(&source.params).await.unwrap();
    sqlx::query(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) \
         INSERT INTO big SELECT i, CASE WHEN i % 7 = 0 THEN NULL ELSE 'row-' || i END \
         FROM n WHERE i <= ?",
    )
    .bind(rows)
    .bind(rows)
    .execute(&pool)
    .await
    .unwrap();
    (source, target)
}

async fn big_job(
    dir: &std::path::Path,
    source: Endpoint,
    target: Endpoint,
    batch_rows: usize,
    cancel: bool,
) -> (Job, Vec<PlannedTable>) {
    let (tables, issues) = plan_tables(&source, &target, &[pick("big", "big")])
        .await
        .unwrap();
    assert!(issues.is_empty());
    assert!(!tables[0].plan.blocking);
    let job = Job {
        runtime: runtime(dir),
        session_id: None,
        transfer_id: "copy-test".into(),
        cancel: Arc::new(AtomicBool::new(cancel)),
        source,
        target,
        conflict: ConflictMode::default(),
        batch_rows,
        total_tables: 1,
    };
    (job, tables)
}

async fn copy_big(
    dir: &std::path::Path,
    source: Endpoint,
    target: Endpoint,
    batch_rows: usize,
) -> TableTransferTableResult {
    let (job, tables) = big_job(dir, source, target, batch_rows, false).await;
    run_job(job, tables).await.tables.remove(0)
}

async fn assert_copied_exactly(source: &Endpoint, target: &Endpoint, rows: i64) {
    let source_pool = get_sqlite_pool(&source.params).await.unwrap();
    let target_pool = get_sqlite_pool(&target.params).await.unwrap();
    let read = |pool: sqlx::Pool<sqlx::Sqlite>| async move {
        sqlx::query_as::<_, (i64, Option<String>)>("SELECT id, name FROM big ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap()
    };
    let copied = read(target_pool).await;
    assert_eq!(copied.len() as i64, rows);
    assert_eq!(copied, read(source_pool).await);
}

#[tokio::test]
async fn a_multi_batch_copy_moves_every_row_once_in_order() {
    let dir = tempfile::tempdir().unwrap();
    // 2,300 rows at 500 per batch: four full batches and a partial one.
    let (source, target) = copy_fixture(dir.path(), 2_300).await;

    let result = copy_big(dir.path(), source.clone(), target.clone(), 500).await;

    assert_eq!(result.status, TransferStatus::Completed);
    assert_eq!(result.rows_read, 2_300);
    assert_eq!(result.rows_written, 2_300);
    assert_copied_exactly(&source, &target, 2_300).await;
}

#[tokio::test]
async fn a_row_count_that_is_an_exact_multiple_of_the_batch_copies_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let (source, target) = copy_fixture(dir.path(), 1_000).await;

    let result = copy_big(dir.path(), source.clone(), target.clone(), 500).await;

    assert_eq!(result.status, TransferStatus::Completed);
    assert_eq!(result.rows_written, 1_000);
    assert_copied_exactly(&source, &target, 1_000).await;
}

#[tokio::test]
async fn an_empty_source_table_completes_with_nothing_written() {
    let dir = tempfile::tempdir().unwrap();
    let (source, target) = copy_fixture(dir.path(), 0).await;

    let result = copy_big(dir.path(), source.clone(), target.clone(), 500).await;

    assert_eq!(result.status, TransferStatus::Completed);
    assert_eq!((result.rows_read, result.rows_written), (0, 0));
}

#[tokio::test]
async fn a_batch_of_one_row_still_streams_every_row() {
    let dir = tempfile::tempdir().unwrap();
    let (source, target) = copy_fixture(dir.path(), 25).await;

    let result = copy_big(dir.path(), source.clone(), target.clone(), 1).await;

    assert_eq!(result.status, TransferStatus::Completed);
    assert_copied_exactly(&source, &target, 25).await;
}

#[tokio::test]
async fn a_cancel_raised_before_the_first_batch_stops_the_stream_without_writing() {
    let dir = tempfile::tempdir().unwrap();
    let (source, target) = copy_fixture(dir.path(), 2_300).await;
    let (job, tables) = big_job(dir.path(), source, target.clone(), 500, true).await;
    let mut result = TableTransferTableResult {
        source_table: "big".into(),
        target_table: "big".into(),
        status: TransferStatus::Running,
        rows_read: 0,
        rows_written: 0,
        rows_skipped: 0,
        rows_failed: 0,
        error: None,
    };

    let status = copy_table(&job, 0, &tables[0], &mut result).await.unwrap();

    assert_eq!(status, TransferStatus::Cancelled);
    assert_eq!((result.rows_read, result.rows_written), (0, 0));
    let pool = get_sqlite_pool(&target.params).await.unwrap();
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM big")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 0);
}

/// Copies `big(id, v <declared>)` between two SQLite files, seeding the source
/// with `values` (SQL literals, so each keeps its own storage class), and
/// returns `(id, typeof(v), hex(v))` for source and target.
async fn copy_typed_column(
    dir: &std::path::Path,
    declared: &str,
    values: &[&str],
) -> (
    TableTransferTableResult,
    Vec<(i64, String, String)>,
    Vec<(i64, String, String)>,
) {
    let source = sqlite_endpoint(&dir.join("typed-src.db")).await;
    let target = sqlite_endpoint(&dir.join("typed-dst.db")).await;
    for endpoint in [&source, &target] {
        let pool = get_sqlite_pool(&endpoint.params).await.unwrap();
        sqlx::query(&format!(
            "CREATE TABLE big (id INTEGER PRIMARY KEY, v {declared})"
        ))
        .execute(&pool)
        .await
        .unwrap();
    }
    let pool = get_sqlite_pool(&source.params).await.unwrap();
    for (id, value) in values.iter().enumerate() {
        sqlx::query(&format!("INSERT INTO big VALUES ({}, {value})", id + 1))
            .execute(&pool)
            .await
            .unwrap();
    }
    let result = copy_big(dir, source.clone(), target.clone(), 2).await;
    let read = |endpoint: Endpoint| async move {
        let pool = get_sqlite_pool(&endpoint.params).await.unwrap();
        sqlx::query_as::<_, (i64, String, String)>(
            "SELECT id, typeof(v), hex(v) FROM big ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap()
    };
    (result, read(source).await, read(target).await)
}

#[tokio::test]
async fn a_blob_column_keeps_the_storage_class_of_every_value() {
    let dir = tempfile::tempdir().unwrap();

    // A BLOB column has no affinity, so it can hold a blob, text, an integer
    // or a real. `typeof` and the bytes must survive the copy.
    let (result, source, target) = copy_typed_column(
        dir.path(),
        "BLOB",
        &["x'00ff10'", "'abc'", "NULL", "7", "2.5", "x''"],
    )
    .await;

    assert_eq!(result.error, None);
    assert_eq!(result.status, TransferStatus::Completed);
    assert_eq!(target, source);
    assert_eq!(
        target.iter().map(|r| r.1.as_str()).collect::<Vec<_>>(),
        ["blob", "text", "null", "integer", "real", "blob"]
    );
}

#[tokio::test]
async fn text_stored_in_a_blob_column_stays_text() {
    let dir = tempfile::tempdir().unwrap();

    let (result, source, target) =
        copy_typed_column(dir.path(), "BLOB", &["'abc'", "x'616263'"]).await;

    assert_eq!(result.error, None);
    assert_eq!(source[0].1, "text");
    assert_eq!(target, source);
}
#[tokio::test]
async fn a_numeric_column_copies_integer_and_real_values_unchanged() {
    let dir = tempfile::tempdir().unwrap();

    let (result, source, target) =
        copy_typed_column(dir.path(), "NUMERIC", &["42", "1.5", "NULL", "-7", "2.25"]).await;

    assert_eq!(result.error, None);
    assert_eq!(result.status, TransferStatus::Completed);
    assert_eq!(target, source);
}

#[tokio::test]
async fn numeric_values_copy_into_other_column_types_or_fail_loudly() {
    // A NUMERIC source column holds integers, reals and text natively. Each
    // target type either stores the value exactly or the copy reports an error;
    // nothing is rounded or reclassified silently.
    for (target_type, values, expect_ok) in [
        ("TEXT", &["42", "1.5"][..], true),
        ("INTEGER", &["42", "-7"][..], true),
        ("INTEGER", &["1.5"][..], false),
        ("REAL", &["42", "1.5", "0.1"][..], true),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let source = sqlite_endpoint(&dir.path().join("s.db")).await;
        let target = sqlite_endpoint(&dir.path().join("t.db")).await;
        for (endpoint, declared) in [(&source, "NUMERIC"), (&target, target_type)] {
            let pool = get_sqlite_pool(&endpoint.params).await.unwrap();
            sqlx::query(&format!(
                "CREATE TABLE big (id INTEGER PRIMARY KEY, v {declared})"
            ))
            .execute(&pool)
            .await
            .unwrap();
        }
        let pool = get_sqlite_pool(&source.params).await.unwrap();
        for (id, value) in values.iter().enumerate() {
            sqlx::query(&format!("INSERT INTO big VALUES ({}, {value})", id + 1))
                .execute(&pool)
                .await
                .unwrap();
        }

        let result = copy_big(dir.path(), source, target.clone(), 500).await;

        if expect_ok {
            assert_eq!(result.error, None, "NUMERIC -> {target_type}");
            assert_eq!(result.rows_written, values.len() as u64);
        } else {
            assert_eq!(
                result.status,
                TransferStatus::Failed,
                "NUMERIC -> {target_type}"
            );
            let pool = get_sqlite_pool(&target.params).await.unwrap();
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM big")
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(count, 0, "a rejected batch must write nothing");
        }
    }
}

#[tokio::test]
async fn a_real_in_a_numeric_column_round_trips_exactly_into_a_text_column() {
    let dir = tempfile::tempdir().unwrap();
    let source = sqlite_endpoint(&dir.path().join("s.db")).await;
    let target = sqlite_endpoint(&dir.path().join("t.db")).await;
    for (endpoint, declared) in [(&source, "NUMERIC"), (&target, "TEXT")] {
        let pool = get_sqlite_pool(&endpoint.params).await.unwrap();
        sqlx::query(&format!(
            "CREATE TABLE big (id INTEGER PRIMARY KEY, v {declared})"
        ))
        .execute(&pool)
        .await
        .unwrap();
    }
    let pool = get_sqlite_pool(&source.params).await.unwrap();
    // Values whose shortest text needs 16-17 significant digits: a copy that
    // rendered a real with 15 would store a different number.
    sqlx::query(
        "INSERT INTO big VALUES (1, 1.2345678901234567), (2, 42), (3, 0.1), \
         (4, 0.30000000000000004), (5, 3.141592653589793), (6, NULL)",
    )
    .execute(&pool)
    .await
    .unwrap();

    let result = copy_big(dir.path(), source.clone(), target.clone(), 500).await;

    assert_eq!(result.error, None);
    let read = |endpoint: Endpoint| async move {
        let pool = get_sqlite_pool(&endpoint.params).await.unwrap();
        sqlx::query_as::<_, (i64, Option<f64>)>("SELECT id, CAST(v AS REAL) FROM big ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap()
    };
    let target_pool = get_sqlite_pool(&target.params).await.unwrap();
    let texts: Vec<(i64, Option<String>, String)> =
        sqlx::query_as("SELECT id, v, typeof(v) FROM big ORDER BY id")
            .fetch_all(&target_pool)
            .await
            .unwrap();
    assert!(texts
        .iter()
        .all(|(_, v, kind)| v.is_none() == (kind == "null")));
    assert!(texts
        .iter()
        .filter(|(_, v, _)| v.is_some())
        .all(|(_, _, kind)| kind == "text"));
    // The stored text must parse back to the exact source number.
    let source_values = read(source).await;
    for ((id, original), (_, stored, _)) in source_values.iter().zip(&texts) {
        let parsed = stored.as_deref().map(|text| text.parse::<f64>().unwrap());
        assert_eq!(parsed, *original, "row {id}: stored {stored:?}");
    }
}

#[tokio::test]
async fn a_numeric_column_copied_into_an_untyped_column_keeps_its_storage_class() {
    let dir = tempfile::tempdir().unwrap();
    let source = sqlite_endpoint(&dir.path().join("s.db")).await;
    let target = sqlite_endpoint(&dir.path().join("t.db")).await;
    for (endpoint, declared) in [(&source, "NUMERIC"), (&target, "")] {
        let pool = get_sqlite_pool(&endpoint.params).await.unwrap();
        sqlx::query(&format!(
            "CREATE TABLE big (id INTEGER PRIMARY KEY, v {declared})"
        ))
        .execute(&pool)
        .await
        .unwrap();
    }
    let pool = get_sqlite_pool(&source.params).await.unwrap();
    sqlx::query("INSERT INTO big VALUES (1, 1.2345678901234567), (2, 42)")
        .execute(&pool)
        .await
        .unwrap();

    let result = copy_big(dir.path(), source, target.clone(), 500).await;

    assert_eq!(result.error, None);
    let pool = get_sqlite_pool(&target.params).await.unwrap();
    let stored: Vec<(String, f64)> =
        sqlx::query_as("SELECT typeof(v), CAST(v AS REAL) FROM big ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(stored[0], ("real".into(), 1.2345678901234567));
    assert_eq!(stored[1].0, "integer");
}

// --- Plugin-backed copy (fake plugin process) ---

use serde_json::json;
use std::sync::Mutex;

/// What a fake PostgreSQL plugin saw and how it answers.
#[derive(Default)]
struct FakePlugin {
    /// Pages `read_rows` serves in order; the last repeats forever.
    pages: Vec<serde_json::Value>,
    calls: Vec<String>,
    inserted: Vec<serde_json::Value>,
    /// `on_conflict` of each `insert_records`.
    conflicts: Vec<String>,
    /// `read_rows` returns this error on its n-th call (1-based).
    fail_read_on: Option<usize>,
    reads: usize,
    skipped_per_batch: u64,
}

fn pg_manifest(version: &str) -> crate::drivers::driver_trait::PluginManifest {
    let mut manifest = crate::plugins::driver::test_manifest();
    manifest.id = "postgresql".into();
    manifest.version = version.into();
    manifest.capabilities.table_copy = true;
    manifest.capabilities.sql_dialect = Some(crate::drivers::driver_trait::SqlDialect::Postgres);
    manifest
}

fn fake_driver(version: &str, plugin: Arc<Mutex<FakePlugin>>) -> Arc<dyn DatabaseDriver> {
    Arc::new(crate::plugins::driver::test_driver_with_manifest(
        pg_manifest(version),
        move |request| {
            let mut state = plugin.lock().unwrap();
            state.calls.push(request.method.clone());
            match request.method.as_str() {
                "read_rows" => {
                    state.reads += 1;
                    if state.fail_read_on == Some(state.reads) {
                        return Err("read_rows: the source went away".into());
                    }
                    let index = (state.reads - 1).min(state.pages.len() - 1);
                    Ok(state.pages[index].clone())
                }
                "insert_records" => {
                    state.conflicts.push(
                        request.params["on_conflict"]
                            .as_str()
                            .unwrap_or("")
                            .to_string(),
                    );
                    let rows = request.params["rows"].clone();
                    let skipped = state.skipped_per_batch;
                    let count = rows.as_array().map_or(0, |r| r.len()) as u64;
                    state.inserted.push(rows);
                    Ok(json!({"affected_rows": count - skipped, "skipped": skipped}))
                }
                "release_session" => Ok(json!({"released": true})),
                other => Err(format!("unexpected {other}")),
            }
        },
    ))
}

fn pg_endpoint(version: &str, plugin: Arc<Mutex<FakePlugin>>) -> Endpoint {
    Endpoint {
        driver: "postgresql".into(),
        dialect: TransferDialect::Postgres,
        params: ConnectionParams {
            driver: "postgresql".into(),
            database: DatabaseSelection::Single("db".into()),
            ..Default::default()
        },
        schema: "public".into(),
        drv: fake_driver(version, plugin),
    }
}

fn int_text_planned() -> PlannedTable {
    use crate::table_transfer::*;
    let columns = [("id", "bigint"), ("name", "text")];
    let source: Vec<_> = columns.iter().map(|(n, t)| table_column(n, t)).collect();
    build_table_plan(&PlanInputs {
        selection: &pick("src", "dst"),
        source_columns: &source,
        target_columns: &source,
        target_dialect: TransferDialect::Postgres,
        target_strict: false,
        estimated_rows: None,
        same_table: false,
    })
}

fn table_column(name: &str, data_type: &str) -> crate::models::TableColumn {
    serde_json::from_value(json!({
        "name": name, "data_type": data_type, "is_pk": false, "is_nullable": true,
        "is_auto_increment": false,
    }))
    .unwrap()
}

fn page_of(ids: std::ops::RangeInclusive<i64>, has_more: bool) -> serde_json::Value {
    json!({
        "columns": [{"name": "id", "type": "int8"}, {"name": "name", "type": "text"}],
        "rows": ids.map(|i| json!([i, format!("n{i}")])).collect::<Vec<_>>(),
        "has_more": has_more, "page": 1, "page_size": 2,
    })
}

async fn run_plugin_copy(
    dir: &std::path::Path,
    version: &str,
    plugin: Arc<Mutex<FakePlugin>>,
    conflict: ConflictMode,
    cancel: bool,
) -> TableTransferTableResult {
    let planned = int_text_planned();
    assert!(!planned.plan.blocking, "{:?}", planned.plan.issues);
    let job = Job {
        runtime: runtime(dir),
        session_id: None,
        transfer_id: "plugin-copy".into(),
        cancel: Arc::new(AtomicBool::new(cancel)),
        source: pg_endpoint(version, plugin.clone()),
        target: pg_endpoint(version, plugin),
        conflict,
        batch_rows: 2,
        total_tables: 1,
    };
    run_job(job, vec![planned]).await.tables.remove(0)
}

fn count(plugin: &Mutex<FakePlugin>, method: &str) -> usize {
    plugin
        .lock()
        .unwrap()
        .calls
        .iter()
        .filter(|c| *c == method)
        .count()
}

#[tokio::test]
async fn a_plugin_copy_pages_until_has_more_is_false_and_releases_the_session() {
    let dir = tempfile::tempdir().unwrap();
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![
            page_of(1..=2, true),
            page_of(3..=4, true),
            page_of(5..=5, false),
        ],
        ..Default::default()
    }));
    let result = run_plugin_copy(
        dir.path(),
        "1.0.0-rc.15",
        plugin.clone(),
        ConflictMode::Fail,
        false,
    )
    .await;
    assert_eq!(result.error, None);
    assert_eq!(result.status, TransferStatus::Completed);
    assert_eq!(
        (result.rows_read, result.rows_written, result.rows_skipped),
        (5, 5, 0)
    );
    assert_eq!(count(&plugin, "read_rows"), 3);
    assert_eq!(count(&plugin, "insert_records"), 3);
    assert_eq!(count(&plugin, "release_session"), 1);
    let state = plugin.lock().unwrap();
    assert_eq!(state.conflicts, vec!["fail"; 3]);
    assert_eq!(state.inserted[0][0], json!({"id": 1, "name": "n1"}));
}

#[tokio::test]
async fn skip_mode_asks_for_skip_and_reports_the_skipped_rows() {
    let dir = tempfile::tempdir().unwrap();
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![page_of(1..=2, false)],
        skipped_per_batch: 1,
        ..Default::default()
    }));
    let result = run_plugin_copy(
        dir.path(),
        "1.0.0-rc.15",
        plugin.clone(),
        ConflictMode::Skip,
        false,
    )
    .await;
    assert_eq!(
        (result.rows_read, result.rows_written, result.rows_skipped),
        (2, 1, 1)
    );
    assert_eq!(plugin.lock().unwrap().conflicts, vec!["skip"]);
}

#[tokio::test]
async fn an_empty_plugin_source_completes_and_still_releases_the_session() {
    let dir = tempfile::tempdir().unwrap();
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![json!({"columns": [], "rows": [], "has_more": false})],
        ..Default::default()
    }));
    let result = run_plugin_copy(
        dir.path(),
        "1.0.0-rc.15",
        plugin.clone(),
        ConflictMode::Fail,
        false,
    )
    .await;
    assert_eq!(result.status, TransferStatus::Completed);
    assert_eq!(count(&plugin, "insert_records"), 0);
    assert_eq!(count(&plugin, "release_session"), 1);
}

#[tokio::test]
async fn a_read_failure_keeps_earlier_batches_and_releases_the_session() {
    let dir = tempfile::tempdir().unwrap();
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![page_of(1..=2, true), page_of(3..=4, true)],
        fail_read_on: Some(2),
        ..Default::default()
    }));
    let result = run_plugin_copy(
        dir.path(),
        "1.0.0-rc.15",
        plugin.clone(),
        ConflictMode::Fail,
        false,
    )
    .await;
    assert_eq!(result.status, TransferStatus::Failed);
    assert_eq!(result.rows_written, 2);
    assert!(result.error.unwrap().contains("source went away"));
    assert_eq!(count(&plugin, "release_session"), 1);
}

#[tokio::test]
async fn a_transfer_cancelled_before_the_first_page_reads_nothing_but_still_releases() {
    let dir = tempfile::tempdir().unwrap();
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![page_of(1..=2, true)],
        ..Default::default()
    }));
    let result = run_plugin_copy(
        dir.path(),
        "1.0.0-rc.15",
        plugin.clone(),
        ConflictMode::Fail,
        true,
    )
    .await;
    assert_eq!(result.status, TransferStatus::NotStarted);
    assert_eq!(count(&plugin, "read_rows"), 0);
}

#[tokio::test]
async fn an_unfixed_plugin_page_cut_by_the_size_budget_stops_before_writing_it() {
    let dir = tempfile::tempdir().unwrap();
    // limit 2, one row returned, more to come: the size budget cut the page.
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![page_of(1..=1, true), page_of(1..=2, false)],
        ..Default::default()
    }));
    let result = run_plugin_copy(
        dir.path(),
        "1.0.0-rc.15",
        plugin.clone(),
        ConflictMode::Fail,
        false,
    )
    .await;
    assert_eq!(result.status, TransferStatus::Failed);
    assert!(result.error.unwrap().contains("rc.16"));
    assert_eq!(count(&plugin, "insert_records"), 0);
    assert_eq!(count(&plugin, "release_session"), 1);

    let fixed = Arc::new(Mutex::new(FakePlugin {
        pages: vec![page_of(1..=1, true), page_of(2..=2, false)],
        ..Default::default()
    }));
    let result = run_plugin_copy(
        dir.path(),
        "1.0.0-rc.16",
        fixed.clone(),
        ConflictMode::Fail,
        false,
    )
    .await;
    assert_eq!(result.status, TransferStatus::Completed);
    assert_eq!(result.rows_written, 2);
}

#[tokio::test]
async fn a_value_the_plugin_cannot_write_exactly_fails_the_batch_before_any_write() {
    let dir = tempfile::tempdir().unwrap();
    let blob_text = json!({
        "columns": [{"name": "id", "type": "int8"}, {"name": "name", "type": "text"}],
        "rows": [[1, "fine"], [2, "BLOB:1:a:Zg=="]],
        "has_more": false,
    });
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![blob_text],
        ..Default::default()
    }));
    let result = run_plugin_copy(
        dir.path(),
        "1.0.0-rc.15",
        plugin.clone(),
        ConflictMode::Fail,
        false,
    )
    .await;
    assert_eq!(result.status, TransferStatus::Failed);
    let error = result.error.unwrap();
    assert!(
        error.contains("row 2") && error.contains("\"name\""),
        "{error}"
    );
    assert!(!error.contains("Zg=="));
    assert_eq!(count(&plugin, "insert_records"), 0);
    assert_eq!(count(&plugin, "release_session"), 1);
}

#[tokio::test]
async fn a_plugin_source_can_write_into_sqlite() {
    let dir = tempfile::tempdir().unwrap();
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![page_of(1..=2, true), page_of(3..=3, false)],
        ..Default::default()
    }));
    let target = sqlite_endpoint(&dir.path().join("t.db")).await;
    let pool = get_sqlite_pool(&target.params).await.unwrap();
    sqlx::query("DROP TABLE dst").execute(&pool).await.unwrap();
    sqlx::query("CREATE TABLE dst (id INTEGER PRIMARY KEY, name TEXT)")
        .execute(&pool)
        .await
        .unwrap();
    let source = pg_endpoint("1.0.0-rc.15", plugin.clone());
    let source_columns = [table_column("id", "bigint"), table_column("name", "text")];
    let target_columns = target
        .drv
        .get_columns(&target.params, "dst", None)
        .await
        .unwrap();
    let planned = build_table_plan(&PlanInputs {
        selection: &pick("src", "dst"),
        source_columns: &source_columns,
        target_columns: &target_columns,
        target_dialect: TransferDialect::Sqlite,
        target_strict: false,
        estimated_rows: None,
        same_table: false,
    });
    assert!(!planned.plan.blocking, "{:?}", planned.plan.issues);
    let job = Job {
        runtime: runtime(dir.path()),
        session_id: None,
        transfer_id: "pg-to-sqlite".into(),
        cancel: Arc::new(AtomicBool::new(false)),
        source,
        target,
        conflict: ConflictMode::Fail,
        batch_rows: 2,
        total_tables: 1,
    };
    let result = run_job(job, vec![planned]).await.tables.remove(0);
    assert_eq!(result.error, None);
    assert_eq!(result.rows_written, 3);
    let rows: Vec<(i64, String)> = sqlx::query_as("SELECT id, name FROM dst ORDER BY id")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(
        rows,
        vec![(1, "n1".into()), (2, "n2".into()), (3, "n3".into())]
    );
    assert_eq!(count(&plugin, "release_session"), 1);
}

#[tokio::test]
async fn the_postgres_side_of_a_copy_is_never_the_same_table_when_the_servers_differ() {
    let a = pg_endpoint("1.0.0-rc.15", Arc::default());
    let mut b = pg_endpoint("1.0.0-rc.15", Arc::default());
    let mut a = a;
    a.params.host = Some("db-one".into());
    b.params.host = Some("db-two".into());
    assert!(!reaches_same_database(
        &a.params,
        &b.params,
        TransferDialect::Postgres
    ));
    b.params.host = Some("DB-ONE".into());
    assert!(reaches_same_database(
        &a.params,
        &b.params,
        TransferDialect::Postgres
    ));
    // Sockets are never provable from the names alone.
    a.params.unix_socket_path = Some("/tmp".into());
    assert!(!reaches_same_database(
        &a.params,
        &b.params,
        TransferDialect::Postgres
    ));
}

#[tokio::test]
async fn a_cancel_that_lands_mid_copy_stops_after_the_batch_and_releases_the_session() {
    let dir = tempfile::tempdir().unwrap();
    let plugin = Arc::new(Mutex::new(FakePlugin {
        pages: vec![
            page_of(1..=2, true),
            page_of(3..=4, true),
            page_of(5..=6, false),
        ],
        ..Default::default()
    }));
    let planned = int_text_planned();
    let cancel = Arc::new(AtomicBool::new(false));
    let job = Job {
        runtime: runtime(dir.path()),
        session_id: None,
        transfer_id: "cancel-mid".into(),
        cancel: cancel.clone(),
        source: pg_endpoint("1.0.0-rc.16", plugin.clone()),
        target: pg_endpoint("1.0.0-rc.16", plugin.clone()),
        conflict: ConflictMode::Fail,
        batch_rows: 2,
        total_tables: 1,
    };
    // Raise the flag once the first batch has been written.
    let watcher = {
        let plugin = plugin.clone();
        tokio::spawn(async move {
            loop {
                if !plugin.lock().unwrap().inserted.is_empty() {
                    cancel.store(true, Ordering::SeqCst);
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
    };
    let result = run_job(job, vec![planned]).await.tables.remove(0);
    watcher.await.unwrap();
    assert_eq!(result.status, TransferStatus::Cancelled);
    assert!(
        result.rows_written >= 2 && result.rows_written < 6,
        "{}",
        result.rows_written
    );
    assert_eq!(count(&plugin, "release_session"), 1);
}
