//! The preview against a plugin that answers with fixed rows: what is sent,
//! and how the answer is read.

use super::*;
use crate::plugins::driver::{test_driver_with_manifest, test_manifest, RpcDriver};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

type Sent = Arc<Mutex<Vec<(String, String)>>>;

/// A plugin with the PostgreSQL dialect under an ID of its own. `answer` is
/// the result of the preview statement, `facts` the row of the catalog lookup.
fn plugin(facts: Value, answer: Value) -> (RpcDriver, Sent) {
    plugin_with(facts, answer, |_| {})
}

fn plugin_with(
    facts: Value,
    answer: Value,
    configure: impl FnOnce(&mut DriverCapabilities),
) -> (RpcDriver, Sent) {
    let sent = Sent::default();
    let log = sent.clone();
    let mut manifest = test_manifest();
    manifest.id = "acme-pg".to_string();
    manifest.capabilities.sql_dialect = Some(SqlDialect::Postgres);
    manifest.capabilities.read_only_queries = true;
    configure(&mut manifest.capabilities);
    let driver = test_driver_with_manifest(manifest, move |rpc| {
        let query = rpc.params["query"].as_str().unwrap_or_default().to_string();
        log.lock()
            .unwrap()
            .push((rpc.method.clone(), query.clone()));
        Ok(if query.contains("relkind") {
            json!({"columns": ["a", "b", "c", "d", "e"], "rows": [facts], "affected_rows": 0})
        } else {
            answer.clone()
        })
    });
    (driver, sent)
}

fn plain_table() -> Value {
    json!(["r", 0, 0, null, 0])
}

fn answer(rows: Value) -> Value {
    json!({
        "columns": ["matching_rows", "country (current)", "country (proposed)", "id"],
        "rows": rows,
        "affected_rows": 0,
        "column_sources": [null, {"table": "customers", "column": "country"}, null, null],
    })
}

fn request(sql: &str, limit: u32) -> DmlPreviewRequest {
    DmlPreviewRequest {
        connection_id: "connection-1".into(),
        sql: sql.into(),
        schema: None,
        database: None,
        limit: Some(limit),
    }
}

const UPDATE: &str = "UPDATE customers SET country = 'DE' WHERE country = 'FR'";

async fn run_preview(driver: &RpcDriver, sql: &str, limit: u32) -> Result<DmlPreview, String> {
    preview_with_driver(driver, &ConnectionParams::default(), request(sql, limit)).await
}

#[tokio::test]
async fn the_count_and_the_sample_come_from_one_call() {
    let rows = json!([[13, "FR", "DE", 1], [13, "FR", "DE", 2]]);
    let (driver, sent) = plugin(plain_table(), answer(rows));
    let preview = run_preview(&driver, UPDATE, 2).await.unwrap();

    assert_eq!(preview.matched_rows, 13);
    assert!(preview.truncated);
    assert!(preview.result.truncated);
    assert_eq!(
        preview.result.columns,
        ["country (current)", "country (proposed)", "id"]
    );
    assert_eq!(
        preview.result.rows,
        [
            [json!("FR"), json!("DE"), json!(1)],
            [json!("FR"), json!("DE"), json!(2)]
        ]
    );
    let sources = preview.result.column_sources.unwrap();
    assert_eq!(sources.len(), 3, "origins stay aligned with the columns");
    assert!(sources[0].is_some());

    let sent = sent.lock().unwrap();
    assert_eq!(sent.len(), 2, "one catalog lookup and one statement");
    assert!(sent.iter().all(|(m, _)| m == "execute_read_only_query"));
    assert!(sent[0].1.contains("relkind"));
    assert_eq!(sent[1].1, preview.preview_sql);
}

#[tokio::test]
async fn no_match_is_a_count_of_zero_and_no_rows() {
    let rows = json!([[0, null, null, null]]);
    let (driver, _) = plugin(plain_table(), answer(rows));
    let preview = run_preview(&driver, UPDATE, 10).await.unwrap();
    assert_eq!(preview.matched_rows, 0);
    assert!(!preview.truncated);
    assert!(preview.result.rows.is_empty());
    assert_eq!(preview.result.columns.len(), 3);
}

#[tokio::test]
async fn a_matching_row_of_nulls_is_not_mistaken_for_no_match() {
    // A count can also arrive as a string.
    let rows = json!([["1", null, null, null]]);
    let (driver, _) = plugin(plain_table(), answer(rows));
    let preview = run_preview(&driver, UPDATE, 10).await.unwrap();
    assert_eq!(preview.matched_rows, 1);
    assert_eq!(
        preview.result.rows,
        [[json!(null), json!(null), json!(null)]]
    );
}

#[tokio::test]
async fn a_full_sample_with_nothing_left_out_is_not_truncated() {
    let rows = json!([[2, "FR", "DE", 1], [2, "FR", "DE", 2]]);
    let (driver, _) = plugin(plain_table(), answer(rows));
    assert!(!run_preview(&driver, UPDATE, 2).await.unwrap().truncated);
}

#[tokio::test]
async fn an_answer_without_a_count_is_an_error_and_not_zero() {
    for rows in [
        json!([]),
        json!([[]]),
        json!([[null, "FR", "DE", 1]]),
        json!([["many"]]),
    ] {
        let (driver, _) = plugin(plain_table(), answer(rows.clone()));
        let error = run_preview(&driver, UPDATE, 10).await.unwrap_err();
        assert_eq!(error, "The preview did not return a row count.", "{rows}");
    }
}

#[tokio::test]
async fn reports_triggers_rules_and_row_level_security() {
    let rows = json!([[1, "FR", "DE", 1]]);
    let (driver, _) = plugin(json!(["p", 2, 1, null, 1]), answer(rows.clone()));
    let preview = run_preview(&driver, UPDATE, 10).await.unwrap();
    assert_eq!((preview.triggers, preview.rules), (2, 1));
    assert!(preview.row_security);

    let (driver, _) = plugin(plain_table(), answer(rows));
    let preview = run_preview(&driver, UPDATE, 10).await.unwrap();
    assert_eq!((preview.triggers, preview.rules), (0, 0));
    assert!(!preview.row_security);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_slow_preview_ends_with_a_reason() {
    let mut manifest = test_manifest();
    manifest.capabilities.sql_dialect = Some(SqlDialect::Postgres);
    let driver = test_driver_with_manifest(manifest, |_| {
        std::thread::sleep(Duration::from_secs(2));
        Err("too late".into())
    });
    let error = preview_within(
        &driver,
        &ConnectionParams::default(),
        UPDATE,
        request(UPDATE, 10),
        Duration::from_millis(50),
    )
    .await
    .unwrap_err();
    assert_eq!(error, "The preview timed out after 0 seconds.");
}

/// The editor runs the cleaned text. An approved write runs as it was sent.
#[tokio::test]
async fn only_the_editor_replaces_typographic_quotes() {
    let sql = "DELETE FROM customers WHERE name = 'a\u{201D}b'";
    let rows = json!([[1, "FR", "DE", 1]]);

    let (driver, _) = plugin(plain_table(), answer(rows.clone()));
    let editor = run_preview(&driver, sql, 10).await.unwrap();
    assert!(editor.preview_sql.contains("'a\"b'"));
    assert_eq!(editor.source_sql, sql);

    let (driver, _) = plugin(plain_table(), answer(rows));
    let approval = preview_before_approval(&driver, &ConnectionParams::default(), request(sql, 10))
        .await
        .unwrap();
    assert!(approval.preview_sql.contains("'a\u{201D}b'"));
    assert_eq!(approval.source_sql, sql);
}

#[tokio::test]
async fn before_approval_nothing_runs_outside_a_protected_read() {
    let rows = json!([[1, "FR", "DE", 1]]);
    let (driver, sent) = plugin_with(plain_table(), answer(rows.clone()), |capabilities| {
        capabilities.read_only_queries = false;
    });
    let error = preview_before_approval(&driver, &ConnectionParams::default(), request(UPDATE, 10))
        .await
        .unwrap_err();
    assert!(error.contains("protected read-only queries"), "{error}");
    assert!(sent.lock().unwrap().is_empty());

    let (driver, sent) = plugin_with(plain_table(), answer(rows), |capabilities| {
        capabilities.sql_dialect = Some(SqlDialect::Mysql);
    });
    let error = preview_before_approval(&driver, &ConnectionParams::default(), request(UPDATE, 10))
        .await
        .unwrap_err();
    assert_eq!(
        error,
        "Preview changes is available for PostgreSQL connections only."
    );
    assert!(sent.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_refused_statement_sends_nothing() {
    for sql in [
        "SELECT 1",
        "INSERT INTO customers VALUES (1)",
        "DELETE FROM customers WHERE id IN (SELECT 1)",
        "UPDATE customers SET id = nextval('s')",
        "DELETE FROM customers; DROP TABLE customers",
    ] {
        let (driver, sent) = plugin(plain_table(), answer(json!([[1]])));
        preview_before_approval(&driver, &ConnectionParams::default(), request(sql, 10))
            .await
            .unwrap_err();
        assert!(sent.lock().unwrap().is_empty(), "{sql}");
    }
}
