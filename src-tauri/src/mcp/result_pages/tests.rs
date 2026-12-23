//! Paged results as a connected client sees them: requests go through
//! `handle_request` with the settings on disk.
//!
//! Storage and the result store are process-global, so each scenario runs in a
//! child test process pointed at a throwaway folder.

use super::super::{handle_request, paths};
use super::*;
use crate::ai_activity::{self, AiActivityEvent};
use crate::ai_approval::{self, ApprovalDecision};
use crate::drivers::registry::register_driver;
use crate::models::DatabaseSelection;
use crate::plugins::driver::{test_driver_with_manifest, test_manifest};
use std::sync::{Arc, Mutex};

const CHILD_ENV: &str = "TABULARIS_MCP_RESULT_PAGES_TEST_CHILD";
const PLUGIN: &str = "test-mcp-result-pages";
/// A cell value that must not show up outside the replies.
const SECRET: &str = "s3cret-cell";

/// The plugin's only table, and every query it was asked to run.
#[derive(Clone, Default)]
struct Reports {
    rows: Arc<Mutex<Vec<Value>>>,
    runs: Arc<Mutex<Vec<Value>>>,
}

impl Reports {
    async fn register(rows: usize) -> Self {
        let reports = Self::default();
        reports.fill(rows);
        let driver = reports.clone();
        let mut manifest = test_manifest();
        manifest.id = PLUGIN.to_string();
        register_driver(test_driver_with_manifest(manifest, move |rpc| {
            if rpc.method != "execute_query" {
                return Err(format!("unexpected method {}", rpc.method));
            }
            driver.runs.lock().unwrap().push(rpc.params.clone());
            let limit = rpc.params["limit"].as_u64().unwrap() as usize;
            let rows = driver.rows.lock().unwrap();
            Ok(json!({
                "columns": ["id", "name"],
                "rows": rows.iter().take(limit).collect::<Vec<_>>(),
                "affected_rows": 0,
                "truncated": rows.len() > limit,
            }))
        }))
        .await;
        reports
    }

    fn fill(&self, rows: usize) {
        *self.rows.lock().unwrap() = (1..=rows)
            .map(|id| json!([id, format!("{SECRET}-{id}")]))
            .collect();
    }

    fn runs(&self) -> usize {
        self.runs.lock().unwrap().len()
    }
}

async fn request(method: &str, params: Value) -> Value {
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let response = handle_request(serde_json::from_value(request).unwrap()).await;
    serde_json::to_value(response.unwrap()).unwrap()
}

/// Calls a tool and returns the text of its result, or its error message.
async fn call(tool: &str, arguments: Value) -> Result<String, String> {
    let params = json!({ "name": tool, "arguments": arguments });
    let response = request("tools/call", params).await;
    match response["error"]["message"].as_str() {
        Some(message) => Err(message.to_string()),
        None => Ok(response["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .to_string()),
    }
}

async fn run(arguments: Value) -> Value {
    let mut all = json!({ "connection_id": "reports", "query": "SELECT * FROM report" });
    let fields = arguments.as_object().unwrap().clone();
    all.as_object_mut().unwrap().extend(fields);
    serde_json::from_str(&call("run_query", all).await.unwrap()).unwrap()
}

async fn fetch(handle: &str, page: usize) -> Result<Value, String> {
    let text = call(FETCH_TOOL, json!({ "handle": handle, "page": page })).await?;
    Ok(serde_json::from_str(&text).unwrap())
}

fn handle(reply: &Value) -> String {
    reply["handle"].as_str().unwrap().to_string()
}

fn ids(reply: &Value) -> Vec<u64> {
    let rows = reply["rows"].as_array().unwrap();
    rows.iter().map(|row| row[0].as_u64().unwrap()).collect()
}

fn range(first: u64, last: u64) -> Vec<u64> {
    (first..=last).collect()
}

fn save_connections(connections: &[(&str, &str, &str, DatabaseSelection)]) {
    let connections: Vec<Value> = connections
        .iter()
        .map(|(id, name, driver, database)| {
            json!({
                "id": id,
                "name": name,
                "params": ConnectionParams {
                    driver: driver.to_string(),
                    host: Some("db.internal".into()),
                    database: database.clone(),
                    ..Default::default()
                }
            })
        })
        .collect();
    write("connections.json", &json!(connections));
}

fn reports_connection() -> (&'static str, &'static str, &'static str, DatabaseSelection) {
    let databases = vec!["app".into(), "archive".into()];
    (
        "reports",
        "Reports",
        PLUGIN,
        DatabaseSelection::Multiple(databases),
    )
}

fn save_settings(settings: Value) {
    write("config.json", &settings);
}

fn write(file: &str, content: &Value) {
    std::fs::write(paths::get_app_config_dir().join(file), content.to_string()).unwrap();
}

fn activity() -> Vec<AiActivityEvent> {
    ai_activity::read_events(&Default::default()).unwrap()
}

/// Runs the calling test again in a child process with its own storage.
/// `true` in that child, which then plays the scenario.
async fn isolated(test: &str) -> bool {
    if std::env::var_os(CHILD_ENV).is_some() {
        save_connections(&[reports_connection()]);
        save_settings(json!({}));
        return true;
    }
    let storage = tempfile::tempdir().unwrap();
    let name = format!("mcp::result_pages::tests::{test}");
    let output = tokio::time::timeout(
        Duration::from_secs(60),
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &name, "--nocapture"])
            .env(CHILD_ENV, "1")
            .env(crate::storage_location::ENV_VAR, storage.path())
            .current_dir(storage.path())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("the isolated scenario must finish promptly")
    .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{test} failed:\n{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr),
    );
    false
}

#[tokio::test]
async fn a_query_without_page_size_answers_as_before() {
    if !isolated("a_query_without_page_size_answers_as_before").await {
        return;
    }
    let reports = Reports::register(2).await;
    let arguments = |extra: Value| {
        let mut all = json!({ "connection_id": "reports", "query": "SELECT 1" });
        let extra = extra.as_object().unwrap().clone();
        all.as_object_mut().unwrap().extend(extra);
        all
    };

    let expected = r#"{
  "columns": [
    "id",
    "name"
  ],
  "rows": [
    [
      1,
      "s3cret-cell-1"
    ],
    [
      2,
      "s3cret-cell-2"
    ]
  ],
  "affected_rows": 0,
  "truncated": false,
  "pagination": null
}"#;
    for extra in [json!({}), json!({ "page_size": null })] {
        let text = call("run_query", arguments(extra)).await.unwrap();
        assert_eq!(text, expected);
    }
    let toon = call("run_query", arguments(json!({ "output_format": "toon" }))).await;
    assert_eq!(
        toon.unwrap(),
        "columns[2]: id,name\nrows[2]:\n  - [2]: 1,\"s3cret-cell-1\"\n  - [2]: 2,\"s3cret-cell-2\"\naffected_rows: 0\ntruncated: false\npagination: null"
    );

    // The driver is asked for the same rows as before, too.
    let _ = call("run_query", arguments(json!({ "limit": 7 }))).await;
    let limits: Vec<_> = reports.runs.lock().unwrap()[..]
        .iter()
        .map(|params| params["limit"].clone())
        .collect();
    assert_eq!(limits, [100, 100, 100, 7]);
}

#[tokio::test]
async fn pages_come_from_one_execution() {
    if !isolated("pages_come_from_one_execution").await {
        return;
    }
    let reports = Reports::register(330).await;

    let first = run(json!({ "page_size": 50, "limit": 1000 })).await;
    let handle = handle(&first);
    assert_eq!(first["columns"], json!(["id", "name"]));
    assert_eq!(ids(&first), range(1, 50));
    assert_eq!(first["snapshot_rows"], 330);
    assert_eq!(first["total_pages"], 7);
    assert_eq!(first["has_more"], true);
    assert_eq!(first["end_of_results"], false);

    // Someone else empties the table and writes other rows.
    reports.rows.lock().unwrap().clear();
    let second = fetch(&handle, 2).await.unwrap();
    assert_eq!(ids(&second), range(51, 100));
    reports.fill(3);

    for (page, first_row, last_row) in [(7, 301, 330), (2, 51, 100), (1, 1, 50), (7, 301, 330)] {
        let reply = fetch(&handle, page).await.unwrap();
        assert_eq!(ids(&reply), range(first_row, last_row));
        assert_eq!(reply["first_row"], first_row);
        assert_eq!(reply["has_more"], page != 7);
        assert_eq!(reply["end_of_results"], page == 7);
        assert_eq!(reply["truncated"], false);
    }
    assert_eq!(fetch(&handle, 2).await.unwrap()["rows"], second["rows"]);
    assert_eq!(reports.runs(), 1, "only run_query may reach the driver");

    let missing = fetch(&handle, 8).await.unwrap_err();
    assert_eq!(missing, "Page 8 does not exist: this result has 7 pages.");

    let closed = call(CLOSE_TOOL, json!({ "handle": handle })).await;
    assert_eq!(closed.unwrap(), "{\n  \"closed\": true\n}");
    let error = fetch(&handle, 2).await.unwrap_err();
    assert!(error.starts_with("This result was closed"), "{error}");
    assert_eq!(reports.runs(), 1);
}

#[tokio::test]
async fn a_built_in_driver_pages_in_both_formats() {
    if !isolated("a_built_in_driver_pages_in_both_formats").await {
        return;
    }
    let file = paths::get_app_config_dir().join("sales.sqlite");
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&file)
        .create_if_missing(true);
    let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
    for statement in [
        "CREATE TABLE sales (id INTEGER, price REAL, note TEXT)",
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25) \
         INSERT INTO sales SELECT i, i / 4.0, 'a, \"b\" ' || i FROM n",
    ] {
        sqlx::query(statement).execute(&pool).await.unwrap();
    }
    register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let database = DatabaseSelection::Single(file.to_string_lossy().into_owned());
    save_connections(&[("sales", "Sales", "sqlite", database)]);

    let query = json!({ "connection_id": "sales", "query": "SELECT * FROM sales ORDER BY id" });
    let first = run(json!({
        "connection_id": "sales", "query": query["query"], "page_size": 10
    }))
    .await;
    let handle = handle(&first);
    assert_eq!(first["columns"], json!(["id", "price", "note"]));

    sqlx::query("INSERT INTO sales VALUES (0, 0, 'new first row')")
        .execute(&pool)
        .await
        .unwrap();
    let json = fetch(&handle, 2).await.unwrap();
    assert_eq!(ids(&json), range(11, 20));
    assert_eq!(json["rows"][0], json!([11, 2.75, "a, \"b\" 11"]));

    sqlx::query("DROP TABLE sales")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    let arguments = json!({ "handle": handle, "page": 3, "output_format": "toon" });
    let toon = call(FETCH_TOOL, arguments).await.unwrap();
    let toon: Value = toon_format::decode_default(&toon).unwrap();
    let mut json = fetch(&handle, 3).await.unwrap();
    assert_eq!(ids(&json), range(21, 25));
    assert_eq!(json["end_of_results"], true);
    json["expires_in_seconds"] = toon["expires_in_seconds"].clone();
    // TOON writes 6.0 as 6, so compare the numbers by value.
    for (toon, json) in toon["rows"]
        .as_array()
        .unwrap()
        .iter()
        .zip(json["rows"].as_array().unwrap())
    {
        assert_eq!(toon[0], json[0]);
        assert_eq!(toon[1].as_f64(), json[1].as_f64());
        assert_eq!(toon[2], json[2]);
    }
    for field in [
        "handle",
        "columns",
        "snapshot_rows",
        "has_more",
        "end_of_results",
    ] {
        assert_eq!(toon[field], json[field], "{field}");
    }
}

#[tokio::test]
async fn a_result_that_fits_on_one_page_has_no_handle() {
    if !isolated("a_result_that_fits_on_one_page_has_no_handle").await {
        return;
    }
    let reports = Reports::register(0).await;

    let empty = run(json!({ "page_size": 10 })).await;
    assert_eq!(empty["columns"], json!(["id", "name"]));
    assert_eq!(empty["rows"], json!([]));

    reports.fill(10);
    let full = run(json!({ "page_size": 10, "limit": 10 })).await;
    assert_eq!(ids(&full), range(1, 10));

    for reply in [&empty, &full] {
        assert_eq!(reply["end_of_results"], true);
        assert_eq!(reply["has_more"], false);
        assert_eq!(reply["truncated"], false);
        assert!(reply.get("handle").is_none());
        assert!(reply.get("expires_in_seconds").is_none());
    }

    // One more row in the table, and the same reply is not the end any more.
    reports.fill(11);
    let cut = run(json!({ "page_size": 10, "limit": 10 })).await;
    assert_eq!(ids(&cut), range(1, 10));
    assert_eq!(cut["end_of_results"], false);
    assert_eq!(cut["truncated"], true);
    assert_eq!(cut["truncated_by"], "limit");
}

#[tokio::test]
async fn a_refused_paged_query_never_reaches_the_driver() {
    if !isolated("a_refused_paged_query_never_reaches_the_driver").await {
        return;
    }
    let reports = Reports::register(5).await;
    let refused = |query: &'static str, page_size: Value, limit: Value| async move {
        call(
            "run_query",
            json!({ "connection_id": "reports", "query": query, "page_size": page_size, "limit": limit }),
        )
        .await
        .unwrap_err()
    };

    for page_size in [json!(0), json!(-1), json!(1.5), json!("10"), json!(1001)] {
        let error = refused("SELECT 1", page_size, Value::Null).await;
        assert_eq!(
            error,
            "Invalid page_size for a paged result: expected a whole number from 1 to 1000"
        );
    }
    for limit in [json!(0), json!(10_001), json!("all")] {
        let error = refused("SELECT 1", json!(10), limit).await;
        assert!(error.starts_with("Invalid limit"), "{error}");
    }
    // Refused before the user is asked to approve it: no app is running here.
    let write = refused("DELETE FROM report", json!(10), Value::Null).await;
    assert!(
        write.starts_with("page_size only works with read"),
        "{write}"
    );

    // The approver turns the read into a write.
    save_settings(json!({ "mcpApprovalMode": "all", "mcpPreflightExplain": false }));
    crate::heartbeat::write_now().unwrap();
    let approver = tokio::spawn(async {
        for _ in 0..200 {
            if let Some(pending) = ai_approval::list_pending().unwrap().into_iter().next() {
                ai_approval::write_decision(&ApprovalDecision {
                    approval_id: pending.id,
                    decided_at: ai_activity::now_iso8601(),
                    decision: "approve".to_string(),
                    reason: None,
                    edited_query: Some("DELETE FROM report".to_string()),
                    preview_sql: None,
                    preview_stale: None,
                })
                .unwrap();
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the query never asked for approval");
    });
    let edited = refused("SELECT 1", json!(10), Value::Null).await;
    approver.await.unwrap();
    assert!(
        edited.starts_with("page_size only works with read"),
        "{edited}"
    );

    assert_eq!(reports.runs(), 0);
}

#[tokio::test]
async fn access_is_checked_on_every_fetch() {
    if !isolated("access_is_checked_on_every_fetch").await {
        return;
    }
    Reports::register(30).await;
    let (id, name, driver, databases) = reports_connection();
    let single = |database: &str| DatabaseSelection::Single(database.to_string());

    // What the user changes in the app, and what the client is told.
    type Change<'a> = (&'a str, Box<dyn Fn() + 'a>, &'a str);
    let changes: [Change; 5] = [
        (
            "disabled for MCP",
            Box::new(|| save_settings(json!({ "mcpDisabledConnections": ["reports"] }))),
            "Connection not found: reports",
        ),
        (
            "deleted",
            Box::new(|| save_connections(&[])),
            "Connection not found: reports",
        ),
        (
            "replaced by another connection with that name",
            Box::new(|| save_connections(&[("other", id, driver, databases.clone())])),
            "This result was released because access to its connection changed",
        ),
        (
            "database removed from the selection",
            Box::new(|| save_connections(&[(id, name, driver, single("app"))])),
            "This result was released because access to its connection changed",
        ),
        (
            "pointed at another database",
            Box::new(|| save_connections(&[(id, name, driver, single("payroll"))])),
            "This result was released because access to its connection changed",
        ),
    ];
    for (label, change, expected) in &changes {
        let first = run(json!({ "page_size": 10, "database": "archive" })).await;
        let handle = handle(&first);
        assert_eq!(ids(&fetch(&handle, 2).await.unwrap()), range(11, 20));

        change();
        let error = fetch(&handle, 2).await.unwrap_err();
        assert!(error.starts_with(expected), "{label}: {error}");

        // Released, not hidden: it does not come back with the access.
        save_connections(&[reports_connection()]);
        save_settings(json!({}));
        let error = fetch(&handle, 2).await.unwrap_err();
        assert!(
            error.contains("access to its connection"),
            "{label}: {error}"
        );
    }

    // Renaming the connection changes nothing about what it may read.
    let handle = handle(&run(json!({ "page_size": 10 })).await);
    save_connections(&[(id, "Renamed", driver, databases.clone())]);
    assert_eq!(ids(&fetch(&handle, 3).await.unwrap()), range(21, 30));

    // Settings that can't be read refuse the page.
    std::fs::write(paths::get_app_config_dir().join("config.json"), "{").unwrap();
    assert!(fetch(&handle, 3).await.is_err());
}

#[tokio::test]
async fn a_new_global_approval_mode_ends_the_result() {
    if !isolated("a_new_global_approval_mode_ends_the_result").await {
        return;
    }
    Reports::register(30).await;
    let global = |mode: &str| save_settings(json!({ "mcpApprovalMode": mode }));

    // Spelling out the default changes nothing.
    let inherited = handle(&run(json!({ "page_size": 10 })).await);
    global("writes_only");
    assert_eq!(ids(&fetch(&inherited, 2).await.unwrap()), range(11, 20));

    global("all");
    let error = fetch(&inherited, 2).await.unwrap_err();
    assert!(error.contains("access to its connection"), "{error}");
    global("writes_only");
    let error = fetch(&inherited, 2).await.unwrap_err();
    assert!(error.contains("access to its connection"), "{error}");

    // A connection with its own mode doesn't follow the global one.
    let file = paths::get_app_config_dir().join("connections.json");
    let mut saved: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    saved[0]["params"]["mcp_approval_mode"] = json!("off");
    write("connections.json", &saved);
    let own = handle(&run(json!({ "page_size": 10 })).await);
    global("all");
    assert_eq!(ids(&fetch(&own, 2).await.unwrap()), range(11, 20));
}

#[tokio::test]
async fn a_renamed_connection_is_logged_by_its_new_name() {
    if !isolated("a_renamed_connection_is_logged_by_its_new_name").await {
        return;
    }
    Reports::register(30).await;
    let handle = handle(&run(json!({ "page_size": 10 })).await);
    let (id, _, driver, databases) = reports_connection();
    save_connections(&[(id, "Renamed", driver, databases)]);
    fetch(&handle, 2).await.unwrap();
    call(CLOSE_TOOL, json!({ "handle": handle })).await.unwrap();

    let events = activity();
    let logged = |tool: &str| {
        let event = events.iter().find(|event| event.tool == tool).unwrap();
        event.connection_name.clone().unwrap()
    };
    assert_eq!(logged("run_query"), "Reports");
    assert_eq!(logged(FETCH_TOOL), "Renamed");
    assert_eq!(logged(CLOSE_TOOL), "Renamed");
}

/// The connection is edited right after `run_query` read it, and changed back
/// before the next fetch. The rows must come from the settings that are checked.
#[cfg(unix)]
#[tokio::test]
async fn the_query_runs_on_the_settings_its_pages_are_checked_against() {
    if !isolated("the_query_runs_on_the_settings_its_pages_are_checked_against").await {
        return;
    }
    let reports = Reports::register(30).await;
    let (id, name, driver, _) = reports_connection();
    let file = paths::get_app_config_dir().join("connections.json");
    let edited = file.with_extension("edited");
    let saved = std::fs::read(&file).unwrap();
    let payroll = DatabaseSelection::Single("payroll".into());
    save_connections(&[(id, name, driver, payroll)]);
    std::fs::rename(&file, &edited).unwrap();

    // Opening a pipe waits for the reader, so the edit lands during its read.
    assert!(std::process::Command::new("mkfifo")
        .arg(&file)
        .status()
        .unwrap()
        .success());
    let editor = std::thread::spawn({
        let (file, saved) = (file.clone(), saved.clone());
        move || {
            let mut pipe = std::fs::OpenOptions::new().write(true).open(&file).unwrap();
            std::fs::rename(&edited, &file).unwrap();
            std::io::Write::write_all(&mut pipe, &saved).unwrap();
        }
    });
    let handle = handle(&run(json!({ "page_size": 10 })).await);
    editor.join().unwrap();

    std::fs::write(&file, &saved).unwrap();
    assert_eq!(ids(&fetch(&handle, 2).await.unwrap()), range(11, 20));
    let database = reports.runs.lock().unwrap()[0]["params"]["database"].clone();
    assert_eq!(database, json!(["app", "archive"]));
}

#[tokio::test]
async fn a_handle_only_works_in_its_session() {
    if !isolated("a_handle_only_works_in_its_session").await {
        return;
    }
    Reports::register(30).await;
    for unknown in ["not-a-handle", "7f0c4b1e-5d0e-4c55-9a53-0c6f0a1b2c3d"] {
        let error = fetch(unknown, 1).await.unwrap_err();
        assert!(error.starts_with("Unknown result handle"), "{error}");
        let close = call(CLOSE_TOOL, json!({ "handle": unknown })).await;
        assert_eq!(close.unwrap_err(), error);
    }

    let handle = handle(&run(json!({ "page_size": 10 })).await);
    assert!(fetch(&handle, 2).await.is_ok());
    request("initialize", json!({})).await;
    let error = fetch(&handle, 2).await.unwrap_err();
    assert!(error.starts_with("Unknown result handle"), "{error}");
}

#[tokio::test]
async fn the_activity_log_has_the_calls_and_not_the_rows() {
    if !isolated("the_activity_log_has_the_calls_and_not_the_rows").await {
        return;
    }
    Reports::register(25).await;
    let first = run(json!({ "page_size": 10, "database": "archive" })).await;
    assert!(first.to_string().contains(SECRET));
    let handle = handle(&first);
    fetch(&handle, 3).await.unwrap();
    call(CLOSE_TOOL, json!({ "handle": handle })).await.unwrap();
    fetch(&handle, 3).await.unwrap_err();

    let mut events = activity();
    events.sort_by(|a, b| a.timestamp.cmp(&b.timestamp));
    let summary: Vec<_> = events
        .iter()
        .map(|event| {
            (
                event.tool.as_str(),
                event.status.as_str(),
                event.connection_name.as_deref(),
                event.database.as_deref(),
                event.rows,
                event.query.is_some(),
            )
        })
        .collect();
    let (reports, archive) = (Some("Reports"), Some("archive"));
    assert_eq!(
        summary,
        [
            ("run_query", "success", reports, archive, Some(10), true),
            (FETCH_TOOL, "success", reports, archive, Some(5), false),
            (CLOSE_TOOL, "success", reports, archive, None, false),
            (FETCH_TOOL, "error", None, None, None, false),
        ]
    );

    for entry in std::fs::read_dir(paths::get_app_config_dir()).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            let content = String::from_utf8_lossy(&std::fs::read(&path).unwrap()).into_owned();
            assert!(!content.contains(SECRET), "{}", path.display());
        }
    }
}

mod stderr {
    use super::*;

    fn tool_call(arguments: Value) -> JsonRpcRequest {
        serde_json::from_value(json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": arguments
        }))
        .unwrap()
    }

    fn response(result: Option<Value>) -> (JsonRpcResponse, String) {
        let error = result.is_none().then(|| invalid_params("Missing page"));
        let response = JsonRpcResponse {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(1)),
            result,
            error,
        };
        let json = serde_json::to_string(&response).unwrap();
        (response, json)
    }

    #[test]
    fn only_calls_that_return_a_page_are_paged() {
        for (arguments, expected) in [
            (
                json!({ "name": FETCH_TOOL, "arguments": {} }),
                Some(FETCH_TOOL),
            ),
            (
                json!({ "name": "run_query", "arguments": { "page_size": 5 } }),
                Some("run_query"),
            ),
            (
                json!({ "name": "run_query", "arguments": { "page_size": null } }),
                None,
            ),
            (json!({ "name": "run_query", "arguments": {} }), None),
            (json!({ "name": "run_query" }), None),
            (json!({ "name": CLOSE_TOOL, "arguments": {} }), None),
            (json!({}), None),
        ] {
            let label = arguments.to_string();
            assert_eq!(paged_tool(&tool_call(arguments)), expected, "{label}");
        }
        let mut other = tool_call(json!({ "name": FETCH_TOOL }));
        other.method = "resources/read".to_string();
        assert_eq!(paged_tool(&other), None);
    }

    #[test]
    fn a_page_is_logged_by_size_and_everything_else_as_it_is() {
        let (page, json) = response(Some(json!({ "content": SECRET })));
        assert_eq!(
            log_text(Some(FETCH_TOOL), &page, &json),
            format!("fetch_result_page page ({} bytes)", json.len())
        );
        assert_eq!(log_text(None, &page, &json), json);

        let (error, json) = response(None);
        assert_eq!(log_text(Some(FETCH_TOOL), &error, &json), json);
    }
}
