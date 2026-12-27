//! Background queries as a connected client sees them: requests go through
//! `handle_request` with the settings on disk.
//!
//! Storage, the jobs and the result store are process-global, so each scenario
//! runs in a child test process pointed at a throwaway folder.

use super::super::{handle_request, paths};
use super::*;
use crate::ai_activity::{self, AiActivityEvent};
use crate::ai_approval::{self, ApprovalDecision, PendingApproval};
use crate::drivers::registry::register_driver;
use crate::models::{ConnectionParams, DatabaseSelection};
use crate::plugins::driver::{test_driver_with_manifest, test_manifest};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

const CHILD_ENV: &str = "TABULARIS_MCP_BACKGROUND_QUERIES_TEST_CHILD";
const PLUGIN: &str = "test-mcp-background-queries";
/// A cell value that must not show up outside the replies.
const SECRET: &str = "s3cret-cell";
const SLOW_COUNT: &str = "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT 2000000000) SELECT count(*) FROM c";

#[derive(Default)]
struct Gate {
    closed: bool,
    /// Every statement the plugin was asked to run.
    runs: Vec<String>,
}

/// A plugin that can't confirm a cancel. It answers while its gate is open,
/// and is as slow as the test needs while it is closed.
#[derive(Clone, Default)]
struct SlowPlugin(Arc<(Mutex<Gate>, Condvar)>);

impl SlowPlugin {
    async fn register(closed: bool) -> Self {
        let plugin = Self::default();
        plugin.0 .0.lock().unwrap().closed = closed;
        let driver = plugin.clone();
        let mut manifest = test_manifest();
        manifest.id = PLUGIN.to_string();
        register_driver(test_driver_with_manifest(manifest, move |rpc| {
            if rpc.method != "execute_query" {
                return Err(format!("unexpected method {}", rpc.method));
            }
            let (gate, opened) = &*driver.0;
            let mut gate = gate.lock().unwrap();
            gate.runs
                .push(rpc.params["query"].as_str().unwrap().to_string());
            let _open = opened.wait_while(gate, |gate| gate.closed).unwrap();
            if rpc.params["query"].as_str().unwrap().contains("missing") {
                return Err(format!("no such table near '{SECRET}'"));
            }
            let limit = rpc.params["limit"].as_u64().unwrap();
            let rows: Vec<Value> = (1..=limit.min(250))
                .map(|id| json!([id, format!("{SECRET}-{id}")]))
                .collect();
            Ok(json!({ "columns": ["id", "name"], "rows": rows, "affected_rows": 0 }))
        }))
        .await;
        plugin
    }

    fn open(&self) {
        self.0 .0.lock().unwrap().closed = false;
        self.0 .1.notify_all();
    }

    fn runs(&self) -> usize {
        self.0 .0.lock().unwrap().runs.len()
    }

    async fn wait_for_runs(&self, runs: usize) {
        eventually("the plugin got the query", || self.runs() == runs).await;
    }
}

async fn eventually(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(Instant::now() < deadline, "never happened: {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

async fn request(method: &str, params: Value) -> Value {
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let response = handle_request(serde_json::from_value(request).unwrap()).await;
    serde_json::to_value(response.unwrap()).unwrap()
}

/// Calls a tool and returns its result, or its error message.
async fn call(tool: &str, arguments: Value) -> Result<Value, String> {
    let params = json!({ "name": tool, "arguments": arguments });
    let response = request("tools/call", params).await;
    match response["error"]["message"].as_str() {
        Some(message) => Err(message.to_string()),
        None => {
            let text = response["result"]["content"][0]["text"].as_str().unwrap();
            Ok(serde_json::from_str(text).unwrap())
        }
    }
}

async fn start(extra: Value) -> Result<Value, String> {
    let mut all = json!({ "connection_id": "reports", "query": "SELECT * FROM report" });
    let extra = extra.as_object().unwrap().clone();
    all.as_object_mut().unwrap().extend(extra);
    call(START_TOOL, all).await
}

fn job(reply: &Value) -> Value {
    json!({ "job_id": reply["job_id"].as_str().unwrap() })
}

async fn status(job: &Value) -> Value {
    call(STATUS_TOOL, job.clone()).await.unwrap()
}

async fn cancel(job: &Value) -> Value {
    call(CANCEL_TOOL, job.clone()).await.unwrap()
}

/// Polls until the job has ended, as a client does.
async fn ended(job: &Value) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let reply = status(job).await;
        let going_on = ["waiting_for_approval", "running", "cancel_requested"];
        if !going_on.contains(&reply["state"].as_str().unwrap()) {
            return reply;
        }
        assert!(Instant::now() < deadline, "still {reply}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

fn save_connections(connections: &[(&str, &str, &str, &str)]) {
    let connections: Vec<Value> = connections
        .iter()
        .map(|(id, name, driver, database)| {
            json!({
                "id": id,
                "name": name,
                "params": ConnectionParams {
                    driver: driver.to_string(),
                    database: DatabaseSelection::Single(database.to_string()),
                    ..Default::default()
                }
            })
        })
        .collect();
    write("connections.json", &json!(connections));
}

const REPORTS: (&str, &str, &str, &str) = ("reports", "Reports", PLUGIN, "app");

fn save_settings(settings: Value) {
    write("config.json", &settings);
}

fn write(file: &str, content: &Value) {
    std::fs::write(paths::get_app_config_dir().join(file), content.to_string()).unwrap();
}

fn activity() -> Vec<AiActivityEvent> {
    ai_activity::read_events(&Default::default()).unwrap()
}

/// The entry of a background query, which is written when it ends.
async fn logged_start() -> AiActivityEvent {
    let find = || {
        activity()
            .into_iter()
            .find(|event| event.tool == START_TOOL)
    };
    eventually("the query was logged", || find().is_some()).await;
    find().unwrap()
}

/// Every query needs approval, and the app is running.
fn ask_for_approval() {
    save_settings(json!({ "mcpApprovalMode": "all", "mcpPreflightExplain": false }));
    crate::heartbeat::write_now().unwrap();
}

async fn pending_approval() -> PendingApproval {
    let first = || ai_approval::list_pending().unwrap().into_iter().next();
    eventually("the app was asked", || first().is_some()).await;
    first().unwrap()
}

fn decide(pending: &PendingApproval, decision: &str, edited_query: Option<&str>) {
    ai_approval::write_decision(&ApprovalDecision {
        approval_id: pending.id.clone(),
        decided_at: ai_activity::now_iso8601(),
        decision: decision.to_string(),
        reason: None,
        edited_query: edited_query.map(str::to_string),
        preview_sql: None,
        preview_stale: None,
    })
    .unwrap();
}

/// Runs the calling test again in a child process with its own storage.
/// `true` in that child, which then plays the scenario.
async fn isolated(test: &str) -> bool {
    if std::env::var_os(CHILD_ENV).is_some() {
        save_connections(&[REPORTS]);
        save_settings(json!({}));
        return true;
    }
    let storage = tempfile::tempdir().unwrap();
    let name = format!("mcp::background_queries::tests::{test}");
    let output = tokio::time::timeout(
        Duration::from_secs(90),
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_query_leaves_the_server_free_and_runs_once() {
    if !isolated("a_slow_query_leaves_the_server_free_and_runs_once").await {
        return;
    }
    let plugin = SlowPlugin::register(true).await;
    let started = start(json!({ "limit": 200, "page_size": 80 }))
        .await
        .unwrap();
    assert_eq!(started["state"], "running");
    let job = job(&started);
    plugin.wait_for_runs(1).await;

    for _ in 0..3 {
        let reply = status(&job).await;
        assert_eq!(reply["state"], "running");
        assert!(reply.get("rows").is_none() && reply.get("handle").is_none());
    }
    let connections = request(
        "tools/call",
        json!({ "name": "list_connections", "arguments": {} }),
    )
    .await;
    assert!(connections.get("error").is_none(), "{connections}");
    assert!(activity().iter().all(|event| event.tool != STATUS_TOOL));

    plugin.open();
    let done = ended(&job).await;
    assert_eq!(done["state"], "completed");
    assert_eq!(done["rows"].as_array().unwrap().len(), 80);
    assert_eq!(done["snapshot_rows"], 200);
    assert_eq!(done["total_pages"], 3);
    assert_eq!(status(&job).await["rows"], done["rows"]);
    let last = json!({ "handle": done["handle"], "page": 3 });
    let last = call(result_pages::FETCH_TOOL, last).await.unwrap();
    assert_eq!(last["rows"].as_array().unwrap().len(), 40);
    assert_eq!(plugin.runs(), 1, "polling must not run the query again");

    let event = logged_start().await;
    assert_eq!((event.status.as_str(), event.rows), ("success", Some(200)));
    assert_eq!(event.query.as_deref(), Some("SELECT * FROM report"));

    // Only the rows are gone when the client closes the result.
    let handle = json!({ "handle": done["handle"] });
    call(result_pages::CLOSE_TOOL, handle).await.unwrap();
    let closed = status(&job).await;
    assert_eq!(closed["state"], "completed");
    let error = closed["result_error"].as_str().unwrap();
    assert!(error.starts_with("This result was closed"), "{error}");
    assert_eq!(plugin.runs(), 1);

    let log = serde_json::to_string(&activity()).unwrap();
    assert!(!log.contains(SECRET));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_small_result_has_a_handle_too() {
    if !isolated("a_small_result_has_a_handle_too").await {
        return;
    }
    SlowPlugin::register(false).await;
    let started = start(json!({ "limit": 3 })).await.unwrap();
    let done = ended(&job(&started)).await;
    assert_eq!(done["rows"].as_array().unwrap().len(), 3);
    assert_eq!(done["truncated"], true);
    assert!(done["handle"].is_string());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn background_results_do_not_push_out_others() {
    if !isolated("background_results_do_not_push_out_others").await {
        return;
    }
    SlowPlugin::register(false).await;
    let paged = json!({
        "connection_id": "reports", "query": "SELECT * FROM report", "page_size": 10
    });
    let paged = call("run_query", paged).await.unwrap();

    // More than `run_query` results have room for.
    let mut jobs = Vec::new();
    for _ in 0..9 {
        let started = job(&start(json!({})).await.unwrap());
        assert_eq!(ended(&started).await["state"], "completed");
        jobs.push(started);
    }

    let second = json!({ "handle": paged["handle"], "page": 2 });
    let second = call(result_pages::FETCH_TOOL, second).await.unwrap();
    assert_eq!(second["rows"].as_array().unwrap().len(), 10);
    let first = status(&jobs[0]).await;
    assert!(first["rows"].is_array(), "{first}");

    // Their handles work like any other.
    let page = json!({ "handle": first["handle"], "page": 1 });
    let page = call(result_pages::FETCH_TOOL, page).await.unwrap();
    assert_eq!(page["rows"], first["rows"]);
    let handle = json!({ "handle": first["handle"] });
    call(result_pages::CLOSE_TOOL, handle.clone())
        .await
        .unwrap();
    let error = call(result_pages::CLOSE_TOOL, handle).await.unwrap_err();
    assert!(error.starts_with("This result was closed"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_query_cancelled_while_it_waits_for_approval_never_runs() {
    if !isolated("a_query_cancelled_while_it_waits_for_approval_never_runs").await {
        return;
    }
    let plugin = SlowPlugin::register(false).await;
    ask_for_approval();
    let started = start(json!({})).await.unwrap();
    assert_eq!(started["state"], "waiting_for_approval");
    let job = job(&started);
    let pending = pending_approval().await;
    assert_eq!(status(&job).await["state"], "waiting_for_approval");

    assert_eq!(cancel(&job).await["state"], "cancelled");
    assert!(
        ai_approval::list_pending().unwrap().is_empty(),
        "the app must stop asking"
    );

    // The user answers the prompt that was still open.
    decide(&pending, "approve", None);
    tokio::time::sleep(Duration::from_millis(800)).await;
    assert_eq!(status(&job).await["state"], "cancelled");
    assert_eq!(plugin.runs(), 0);
    assert_eq!(logged_start().await.status, "cancelled");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_approved_query_runs_as_the_user_left_it() {
    if !isolated("an_approved_query_runs_as_the_user_left_it").await {
        return;
    }
    let plugin = SlowPlugin::register(false).await;
    ask_for_approval();

    let approved = job(&start(json!({})).await.unwrap());
    decide(
        &pending_approval().await,
        "approve",
        Some("SELECT 2 FROM report"),
    );
    assert_eq!(ended(&approved).await["state"], "completed");
    assert_eq!(plugin.0 .0.lock().unwrap().runs, ["SELECT 2 FROM report"]);
    assert_eq!(
        logged_start().await.query.as_deref(),
        Some("SELECT 2 FROM report")
    );

    let denied = job(&start(json!({})).await.unwrap());
    decide(&pending_approval().await, "deny", None);
    let denied = ended(&denied).await;
    assert_eq!(denied["state"], "failed");
    assert_eq!(denied["error"], "Query denied by user");

    let edited = job(&start(json!({})).await.unwrap());
    decide(
        &pending_approval().await,
        "approve",
        Some("DELETE FROM report"),
    );
    let edited = ended(&edited).await;
    assert_eq!(edited["state"], "failed");
    assert_eq!(edited["error"], READS_ONLY);
    assert_eq!(plugin.runs(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_plugin_that_cannot_confirm_is_never_reported_as_cancelled() {
    if !isolated("a_plugin_that_cannot_confirm_is_never_reported_as_cancelled").await {
        return;
    }
    let plugin = SlowPlugin::register(true).await;
    let job = job(&start(json!({})).await.unwrap());
    plugin.wait_for_runs(1).await;

    let reply = cancel(&job).await;
    assert_eq!(reply["state"], "cancel_unconfirmed");
    let error = reply["error"].as_str().unwrap();
    assert!(
        error.starts_with("Cancel requested, not confirmed"),
        "{error}"
    );
    // A late answer changes nothing.
    plugin.open();
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(status(&job).await["state"], "cancel_unconfirmed");
    assert_eq!(cancel(&job).await["state"], "cancel_unconfirmed");

    let event = logged_start().await;
    assert_eq!(event.status, "error");
    assert!(event.error.unwrap().contains("not confirmed"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sqlite_confirms_a_cancel() {
    if !isolated("sqlite_confirms_a_cancel").await {
        return;
    }
    let file = paths::get_app_config_dir().join("sales.sqlite");
    std::fs::write(&file, "").unwrap();
    register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    save_connections(&[("sales", "Sales", "sqlite", file.to_str().unwrap())]);

    let slow = json!({ "connection_id": "sales", "query": SLOW_COUNT });
    let job = job(&start(slow).await.unwrap());
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(status(&job).await["state"], "running");
    cancel(&job).await;
    assert_eq!(ended(&job).await["state"], "cancelled");
    assert_eq!(logged_start().await.status, "cancelled");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_cancel_after_the_result_leaves_it() {
    if !isolated("a_cancel_after_the_result_leaves_it").await {
        return;
    }
    SlowPlugin::register(false).await;
    let job = job(&start(json!({})).await.unwrap());
    ended(&job).await;
    let reply = cancel(&job).await;
    assert_eq!(reply["state"], "completed");
    assert!(reply["message"].as_str().unwrap().contains("query_status"));
    assert!(status(&job).await["rows"].is_array());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_reads_start() {
    if !isolated("only_reads_start").await {
        return;
    }
    let plugin = SlowPlugin::register(false).await;
    for query in ["DELETE FROM report", "SELECT 1; DROP TABLE report"] {
        assert_eq!(
            start(json!({ "query": query })).await.unwrap_err(),
            READS_ONLY
        );
    }
    save_settings(json!({ "mcpDisabledConnections": ["reports"] }));
    let error = start(json!({})).await.unwrap_err();
    assert_eq!(error, "Connection not found: reports");
    for limit in [json!(0), json!(10_001)] {
        assert!(start(json!({ "limit": limit })).await.is_err());
    }
    assert_eq!(plugin.runs(), 0);
    assert_eq!(activity().len(), 5, "refused calls are logged at once");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn access_is_checked_after_approval() {
    if !isolated("access_is_checked_after_approval").await {
        return;
    }
    let plugin = SlowPlugin::register(false).await;
    ask_for_approval();
    let started = job(&start(json!({})).await.unwrap());
    let pending = pending_approval().await;
    // Another database, on the same connection.
    save_connections(&[("reports", "Reports", PLUGIN, "archive")]);
    decide(&pending, "approve", None);
    let reply = ended(&started).await;
    assert_eq!(reply["state"], "failed");
    assert_eq!(plugin.runs(), 0);
    let error = logged_start().await.error.unwrap();
    assert!(error.contains("did not run"), "{error}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn access_is_checked_when_the_query_ends_and_on_every_poll() {
    if !isolated("access_is_checked_when_the_query_ends_and_on_every_poll").await {
        return;
    }
    let disable = || save_settings(json!({ "mcpDisabledConnections": ["reports"] }));
    let plugin = SlowPlugin::register(true).await;

    // Taken away while the query runs, and given back afterwards.
    let during = job(&start(json!({})).await.unwrap());
    plugin.wait_for_runs(1).await;
    disable();
    plugin.open();
    assert_eq!(ended(&during).await["state"], "failed");
    let error = logged_start().await.error.unwrap();
    assert!(error.contains("its result was discarded"), "{error}");
    save_settings(json!({}));
    let reply = status(&during).await;
    assert_eq!(reply["state"], "failed");
    assert!(reply.get("rows").is_none());

    // Taken away once the result is there.
    let after = job(&start(json!({})).await.unwrap());
    assert!(ended(&after).await["rows"].is_array());
    disable();
    for _ in 0..2 {
        let reply = status(&after).await;
        assert_eq!(reply["state"], "completed");
        assert!(reply.get("rows").is_none() && reply["result_error"].is_string());
        save_settings(json!({}));
    }

    // The text of an error can quote data.
    let failing = job(&start(json!({ "query": "SELECT * FROM missing" }))
        .await
        .unwrap());
    let shown = ended(&failing).await;
    assert!(shown["error"].as_str().unwrap().contains(SECRET));
    disable();
    let hidden = status(&failing).await;
    assert_eq!(hidden["state"], "failed");
    assert!(!hidden.to_string().contains(SECRET));
    assert_eq!(plugin.runs(), 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pause_while_the_query_runs_discards_its_result() {
    if !isolated("a_pause_while_the_query_runs_discards_its_result").await {
        return;
    }
    let plugin = SlowPlugin::register(true).await;
    let started = job(&start(json!({})).await.unwrap());
    plugin.wait_for_runs(1).await;
    save_settings(json!({ "mcpEnabled": false }));
    plugin.open();
    let error = logged_start().await.error.unwrap();
    assert!(error.contains("MCP access is disabled"), "{error}");

    // Access back on: the result is gone.
    save_settings(json!({}));
    let reply = status(&started).await;
    assert_eq!(reply["state"], "failed");
    assert!(reply.get("rows").is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_activity_log_has_the_current_connection_name() {
    if !isolated("the_activity_log_has_the_current_connection_name").await {
        return;
    }
    let plugin = SlowPlugin::register(true).await;
    let job = job(&start(json!({})).await.unwrap());
    plugin.wait_for_runs(1).await;
    save_connections(&[("reports", "Monthly reports", PLUGIN, "app")]);
    plugin.open();
    assert_eq!(ended(&job).await["state"], "completed");
    let event = logged_start().await;
    assert_eq!(event.connection_name.as_deref(), Some("Monthly reports"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_some_queries_run_at_a_time() {
    if !isolated("only_some_queries_run_at_a_time").await {
        return;
    }
    let plugin = SlowPlugin::register(true).await;
    let mut started = Vec::new();
    for _ in 0..LIMITS.active {
        started.push(job(&start(json!({})).await.unwrap()));
    }
    let error = start(json!({})).await.unwrap_err();
    assert!(error.starts_with("4 background queries"), "{error}");
    cancel(&started[0]).await;
    assert!(start(json!({})).await.is_ok());
    plugin.open();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_session_stops_the_queries_before_it() {
    if !isolated("a_new_session_stops_the_queries_before_it").await {
        return;
    }
    let plugin = SlowPlugin::register(true).await;
    let running = job(&start(json!({})).await.unwrap());
    plugin.wait_for_runs(1).await;
    request("initialize", json!({})).await;

    for tool in [STATUS_TOOL, CANCEL_TOOL] {
        for id in [running.clone(), json!({ "job_id": "nonsense" })] {
            let error = call(tool, id).await.unwrap_err();
            assert!(error.starts_with("Unknown job"), "{error}");
        }
    }
    let event = logged_start().await;
    assert!(event.error.unwrap().contains("not confirmed"));
    plugin.open();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shutdown_ends_and_logs_every_query() {
    if !isolated("a_shutdown_ends_and_logs_every_query").await {
        return;
    }
    let plugin = SlowPlugin::register(true).await;
    start(json!({})).await.unwrap();
    plugin.wait_for_runs(1).await;
    ask_for_approval();
    start(json!({})).await.unwrap();
    pending_approval().await;

    let began = Instant::now();
    stop_all().await;
    assert!(began.elapsed() < Duration::from_secs(2));

    assert!(ai_approval::list_pending().unwrap().is_empty());
    let mut statuses: Vec<_> = activity().into_iter().map(|event| event.status).collect();
    statuses.sort();
    assert_eq!(statuses, ["cancelled", "error"]);
    assert_eq!(plugin.runs(), 1);
    assert!(start(json!({})).await.is_err());
    plugin.open();
}

#[test]
fn the_start_tool_describes_the_limits() {
    let [start, ..] = tools("json");
    let description = start.description.unwrap();
    let limits = "Up to 4 run at a time, for up to 30 minutes each.";
    assert!(description.contains(limits), "{description}");
}

#[test]
fn rows_do_not_reach_stderr() {
    let call = |name: &str| {
        let request = json!({
            "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name }
        });
        result_pages::paged_tool(&serde_json::from_value(request).unwrap())
    };
    assert_eq!(call(STATUS_TOOL), Some(STATUS_TOOL));
    assert_eq!(call(CANCEL_TOOL), Some(CANCEL_TOOL));
    assert_eq!(call(START_TOOL), None);
}
