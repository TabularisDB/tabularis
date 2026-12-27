//! The MCP access switch, seen by a client that stays connected while the user
//! turns it off and on again. Requests go through `handle_request` with the
//! settings on disk, the way the running server gets them.
//!
//! Storage is process-global, so the scenario runs in a child test process
//! pointed at a throwaway folder.

use super::*;
use crate::ai_approval;
use crate::heartbeat;
use crate::models::DatabaseSelection;
use crate::plugins::driver::{test_driver_with_manifest, test_manifest};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

const CHILD_ENV: &str = "TABULARIS_MCP_ACCESS_SWITCH_TEST_CHILD";
const TEST: &str = "mcp::access_switch_tests::the_switch_applies_to_a_connected_client";
const PLUGIN: &str = "test-mcp-access-switch";
const CLASSIFIER: &str = "test-mcp-access-switch-classifier";
const DISABLED: &str =
    "MCP access is disabled in Tabularis. The user can enable it in MCP Server → Safety.";

async fn request(method: &str, params: Value) -> Value {
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let response = handle_request(serde_json::from_value(request).unwrap()).await;
    serde_json::to_value(response.unwrap()).unwrap()
}

async fn call(tool: &str, arguments: Value) -> Value {
    request(
        "tools/call",
        json!({ "name": tool, "arguments": arguments }),
    )
    .await
}

async fn query(connection: &str, query: &str) -> Value {
    call(
        "run_query",
        json!({ "connection_id": connection, "query": query }),
    )
    .await
}

fn assert_disabled(response: &Value, label: &str) {
    assert_eq!(
        response["error"],
        json!({ "code": -32000, "message": DISABLED }),
        "{label}"
    );
    assert!(response.get("result").is_none(), "{label}");
}

/// Writes `config.json` the way the Safety tab leaves it.
fn save_settings(enabled: Option<bool>, access: &Value) {
    let mut settings = json!({
        "mcpApprovalMode": "writes_only",
        "mcpApprovalTimeoutSeconds": 20,
        "mcpPreflightExplain": false,
        "mcpReadonlyConnections": ["plugin-ro"],
    });
    let fields = settings.as_object_mut().unwrap();
    fields.extend(access.as_object().unwrap().clone());
    if let Some(enabled) = enabled {
        fields.insert("mcpEnabled".into(), json!(enabled));
    }
    let path = paths::get_app_config_dir().join("config.json");
    std::fs::write(path, settings.to_string()).unwrap();
}

/// What the client can reach with the switch on, under the given access rules.
async fn assert_rules_apply(label: &str) {
    let listed = call("list_connections", json!({})).await.to_string();
    let resources = request("resources/list", json!({})).await.to_string();
    for (id, shared) in [("builtin", true), ("plugin", true), ("hidden", false)] {
        assert_eq!(listed.contains(id), shared, "{label}: {id} in the tool");
        assert_eq!(resources.contains(id), shared, "{label}: {id} as resource");
        let read = query(id, "SELECT 1").await;
        assert_eq!(read.get("result").is_some(), shared, "{label}: {read}");
    }
    let hidden = query("hidden", "SELECT 1").await;
    assert_eq!(hidden["error"]["message"], "Connection not found: hidden");
    let write = query("plugin-ro", "DELETE FROM t").await;
    let message = write["error"]["message"].as_str().unwrap();
    assert!(message.contains("read-only mode"), "{label}: {message}");
}

async fn assert_everything_is_refused(label: &str) {
    for (method, params) in [
        ("resources/list", json!({})),
        (
            "resources/read",
            json!({ "uri": "tabularis://connections" }),
        ),
        (
            "resources/read",
            json!({ "uri": "tabularis://builtin/schema" }),
        ),
        ("tools/call", json!({ "name": "list_connections" })),
    ] {
        assert_disabled(&request(method, params).await, label);
    }
    for id in ["builtin", "plugin", "hidden", "no-such-connection"] {
        assert_disabled(&query(id, "SELECT 1").await, label);
        for tool in ["list_databases", "list_tables", "describe_table"] {
            let arguments = json!({ "connection_id": id, "table_name": "t" });
            assert_disabled(&call(tool, arguments).await, label);
        }
    }

    // A client may start while access is off: it connects and learns the tools,
    // which name no connection.
    let hello = request("initialize", json!({})).await;
    assert!(hello.get("result").is_some(), "{label}");
    let tools = request("tools/list", json!({})).await;
    assert!(!tools["result"]["tools"].as_array().unwrap().is_empty());
}

/// Sends a write that needs approval, changes the switch while it waits, then
/// approves it, as sent or edited.
async fn approve_write(
    connection: &str,
    enabled_meanwhile: bool,
    edited: Option<&str>,
    access: &Value,
) -> Value {
    save_settings(Some(true), access);
    heartbeat::write_now().unwrap();
    let access = access.clone();
    let edited = edited.map(str::to_string);
    let approver = tokio::spawn(async move {
        for _ in 0..200 {
            if let Some(pending) = ai_approval::list_pending().unwrap().into_iter().next() {
                save_settings(Some(enabled_meanwhile), &access);
                ai_approval::write_decision(&ai_approval::ApprovalDecision {
                    approval_id: pending.id,
                    decided_at: ai_activity::now_iso8601(),
                    decision: "approve".to_string(),
                    reason: None,
                    edited_query: edited,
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
    let response = query(connection, "INSERT INTO t VALUES (1)").await;
    approver.await.unwrap();
    response
}

#[tokio::test]
async fn the_switch_applies_to_a_connected_client() {
    if std::env::var_os(CHILD_ENV).is_none() {
        run_in_isolated_storage().await;
        return;
    }

    crate::drivers::registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let executed = Arc::new(AtomicUsize::new(0));
    let counter = executed.clone();
    let mut manifest = test_manifest();
    manifest.id = PLUGIN.to_string();
    let plugin = test_driver_with_manifest(manifest, move |rpc| match rpc.method.as_str() {
        "execute_query" => {
            counter.fetch_add(1, Ordering::SeqCst);
            Ok(json!({ "columns": ["n"], "rows": [[1]], "affected_rows": 0 }))
        }
        other => Err(format!("unexpected method {other}")),
    });
    crate::drivers::registry::register_driver(plugin).await;

    let opt_out = json!({ "mcpDisabledDefault": false, "mcpDisabledConnections": ["hidden"] });
    let opt_in = json!({
        "mcpDisabledDefault": true,
        "mcpAllowedConnections": ["builtin", "plugin", "plugin-ro"],
    });
    for (mode, access) in [("opt-out", &opt_out), ("opt-in", &opt_in)] {
        save_settings(None, access);
        assert_rules_apply(mode).await;

        save_settings(Some(false), access);
        let before = executed.load(Ordering::SeqCst);
        assert_everything_is_refused(mode).await;
        assert_eq!(executed.load(Ordering::SeqCst), before, "{mode}");

        save_settings(Some(true), access);
        assert_rules_apply(mode).await;
    }

    let rows = || async {
        let count = query("builtin", "SELECT COUNT(*) AS n FROM t").await;
        let text = count["result"]["content"][0]["text"].as_str().unwrap();
        let result: Value = serde_json::from_str(text).unwrap();
        result["rows"][0][0].as_i64().unwrap()
    };
    let before = executed.load(Ordering::SeqCst);
    for connection in ["builtin", "plugin"] {
        assert_disabled(
            &approve_write(connection, false, None, &opt_in).await,
            connection,
        );
    }
    save_settings(Some(true), &opt_in);
    assert_eq!(executed.load(Ordering::SeqCst), before, "plugin write ran");
    assert_eq!(rows().await, 0, "SQLite write ran");

    for connection in ["builtin", "plugin"] {
        let response = approve_write(connection, true, None, &opt_in).await;
        assert!(response.get("result").is_some(), "{connection}: {response}");
    }
    assert_eq!(executed.load(Ordering::SeqCst), before + 1);
    assert_eq!(rows().await, 1);

    // The switch goes off while the plugin still classifies the approver's edit.
    let ran = Arc::new(AtomicUsize::new(0));
    let counter = ran.clone();
    let mut manifest = test_manifest();
    manifest.id = CLASSIFIER.to_string();
    manifest.capabilities.query_classification = true;
    let access = json!({ "mcpDisabledDefault": true, "mcpAllowedConnections": ["classifier"] });
    let when_off = access.clone();
    let classifier = test_driver_with_manifest(manifest, move |rpc| match rpc.method.as_str() {
        "classify_query" => {
            if rpc.params["query"] == "edited, then paused" {
                save_settings(Some(false), &when_off);
            }
            Ok(json!({ "kind": "write" }))
        }
        "execute_query" => {
            counter.fetch_add(1, Ordering::SeqCst);
            Ok(json!({ "columns": [], "rows": [], "affected_rows": 1 }))
        }
        other => Err(format!("unexpected method {other}")),
    });
    crate::drivers::registry::register_driver(classifier).await;
    let refused = approve_write("classifier", true, Some("edited, then paused"), &access).await;
    assert_disabled(&refused, "paused while classifying the edit");
    assert_eq!(ran.load(Ordering::SeqCst), 0);
    let allowed = approve_write("classifier", true, Some("edited"), &access).await;
    assert!(allowed.get("result").is_some(), "{allowed}");
    assert_eq!(ran.load(Ordering::SeqCst), 1);

    // A refused call stays visible to the user in the activity log.
    let log = ai_activity::read_events(&Default::default()).unwrap();
    assert!(log
        .iter()
        .any(|event| event.tool == "list_connections" && event.error.as_deref() == Some(DISABLED)));

    std::fs::write(paths::get_app_config_dir().join("config.json"), "{").unwrap();
    let broken = call("list_connections", json!({})).await;
    assert!(broken.get("result").is_none(), "unreadable settings");
}

async fn run_in_isolated_storage() {
    let fixture = tempfile::tempdir().unwrap();
    let database = fixture.path().join("app.sqlite");
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&database)
        .create_if_missing(true);
    let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
    sqlx::query("CREATE TABLE t (n INTEGER)")
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    write_connections(fixture.path(), &database.to_string_lossy());

    let output = tokio::time::timeout(
        Duration::from_secs(60),
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env(CHILD_ENV, "1")
            .env(crate::storage_location::ENV_VAR, fixture.path())
            .current_dir(fixture.path())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("the isolated MCP switch scenario must finish promptly")
    .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "isolated MCP switch scenario failed:\n{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr),
    );
}

fn write_connections(folder: &Path, database: &str) {
    let connections: Vec<Value> = [
        ("builtin", "sqlite"),
        ("plugin", PLUGIN),
        ("plugin-ro", PLUGIN),
        ("hidden", PLUGIN),
        ("classifier", CLASSIFIER),
    ]
    .into_iter()
    .map(|(id, driver)| {
        json!({
            "id": id,
            "name": id,
            "params": ConnectionParams {
                driver: driver.to_string(),
                database: DatabaseSelection::Single(database.to_string()),
                ..Default::default()
            }
        })
    })
    .collect();
    std::fs::write(
        folder.join("connections.json"),
        serde_json::to_vec(&connections).unwrap(),
    )
    .unwrap();
}
