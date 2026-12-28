//! `explain_query` against a plugin that records what it is asked, and against
//! a real SQLite file. "Refused" has to mean that nothing reached the driver.
//!
//! Storage is process-global, so the scenario runs in a child test process
//! pointed at a throwaway folder.

use super::*;
use crate::heartbeat;
use crate::models::DatabaseSelection;
use crate::plugins::driver::{test_driver_with_manifest, test_manifest};
use std::sync::Mutex;
use std::time::Duration;

const CHILD_ENV: &str = "TABULARIS_MCP_QUERY_PLAN_TEST_CHILD";
const TEST: &str = "mcp::query_plan::tests::plans_one_read_and_never_runs_it";
const READ: &str = "SELECT * FROM users WHERE id = 42";
const EDITED: &str = "SELECT id FROM users";

type Calls = Arc<Mutex<Vec<Value>>>;
type Edit = fn(&mut Vec<Value>);

async fn register_plugin(id: &str, explain: bool, calls: &Calls) {
    let log = calls.clone();
    let mut manifest = test_manifest();
    manifest.id = id.to_string();
    manifest.capabilities.explain = explain;
    manifest.capabilities.schemas = id == "schemas";
    manifest.capabilities.read_only_queries = id == "protected";
    manifest.capabilities.sql_dialect = Some(SqlDialect::Sqlite);
    let driver = test_driver_with_manifest(manifest, move |rpc| {
        let field = |name: &str| rpc.params[name].clone();
        let mut call = vec![
            json!(rpc.method),
            field("query"),
            field("analyze"),
            field("schema"),
        ];
        if field("params")["read_only"] == true {
            call.push(json!("read-only session"));
        }
        log.lock().unwrap().push(json!(call));
        if field("query")
            .as_str()
            .unwrap_or_default()
            .contains("secrets")
        {
            return Err("permission denied for table secrets".into());
        }
        // Executors answer as well, so a call that must not happen shows up.
        Ok(json!({ "root": { "node_type": "Index Scan", "relation": "users", "plan_rows": 1 } }))
    });
    driver_registry::register_driver(driver).await;
}

struct Client {
    calls: Calls,
    config: AppConfig,
}

impl Client {
    /// Returns the answer (or the error message), the audit entry and the calls.
    async fn ask(&self, arguments: Value) -> (Result<Value, String>, CallAudit, Vec<Value>) {
        self.calls.lock().unwrap().clear();
        let mut audit = CallAudit::for_tool("explain_query");
        let result = dispatch_tool(
            "explain_query",
            arguments.as_object(),
            &self.config,
            "query-plan-test",
            &mut audit,
        )
        .await
        .map(|value| serde_json::from_str(value["content"][0]["text"].as_str().unwrap()).unwrap())
        .map_err(|error| error.message);
        (
            result,
            audit,
            std::mem::take(&mut self.calls.lock().unwrap()),
        )
    }

    async fn assert_refused(&self, arguments: Value, message: &str) {
        let label = arguments.to_string();
        let (result, _, calls) = self.ask(arguments).await;
        let error = result.expect_err(&label);
        assert!(error.contains(message), "{label}: {error}");
        assert!(calls.is_empty(), "{label}: the driver got {calls:?}");
    }
}

/// Plays the approval dialog for the next request.
fn decide(decision: &'static str, edited: Option<&'static str>) -> tokio::task::JoinHandle<()> {
    decide_after(decision, edited, |_| {})
}

/// Runs `meanwhile` on the waiting request before it is decided.
fn decide_after(
    decision: &'static str,
    edited: Option<&'static str>,
    meanwhile: impl FnOnce(&ai_approval::PendingApproval) + Send + 'static,
) -> tokio::task::JoinHandle<()> {
    heartbeat::write_now().unwrap();
    tokio::spawn(async move {
        for _ in 0..200 {
            if let Some(pending) = ai_approval::list_pending().unwrap().into_iter().next() {
                assert_eq!(pending.query_kind, "select");
                assert!(pending.explain_plan.is_none());
                meanwhile(&pending);
                ai_approval::write_decision(&ai_approval::ApprovalDecision {
                    approval_id: pending.id,
                    decided_at: ai_activity::now_iso8601(),
                    decision: decision.to_string(),
                    reason: None,
                    edited_query: edited.map(str::to_string),
                    preview_sql: None,
                    preview_stale: None,
                })
                .unwrap();
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the plan never asked for approval");
    })
}

fn save_settings(settings: Value) {
    let path = paths::get_app_config_dir().join("config.json");
    std::fs::write(path, settings.to_string()).unwrap();
}

#[tokio::test]
async fn plans_one_read_and_never_runs_it() {
    if std::env::var_os(CHILD_ENV).is_none() {
        run_in_isolated_storage().await;
        return;
    }

    let calls = Calls::default();
    for (id, explain) in [
        ("plans", true),
        ("schemas", true),
        ("protected", true),
        ("no-explain", false),
    ] {
        register_plugin(id, explain, &calls).await;
    }
    driver_registry::register_driver(crate::drivers::sqlite::SqliteDriver::new()).await;
    let mut client = Client {
        calls,
        config: AppConfig {
            mcp_disabled_connections: Some(vec!["hidden".into()]),
            mcp_approval_timeout_seconds: Some(20),
            ..Default::default()
        },
    };
    let ask =
        |connection: &str, query: &str| json!({ "connection_id": connection, "query": query });

    // A plain read: one estimate-only call, and no approval in the default mode.
    // MCP read-only mode allows reads, so it allows their plans.
    for readonly in [false, true] {
        client.config.mcp_readonly_default = Some(readonly);
        let (plan, audit, calls) = client.ask(ask("plans", &format!(" {READ}; "))).await;
        assert_eq!(calls, [json!(["explain_query", READ, false, null])]);
        assert_eq!(
            plan.unwrap()["operations"],
            json!([{ "depth": 0, "operation": "Index Scan", "relation": "users",
                     "estimated_rows": 1 }])
        );
        assert_eq!(audit.query.as_deref(), Some(READ));
        assert_eq!(audit.query_kind.as_deref(), Some("select"));
        assert_eq!(audit.connection_name.as_deref(), Some("plans"));
        assert!(audit.approval_id.is_none());
    }

    for query in [
        "SELECT 1; SELECT 2",
        "SELECT 1; DELETE FROM users",
        "INSERT INTO users VALUES (1)",
        "UPDATE users SET id = 1",
        "DELETE FROM users",
        "WITH gone AS (DELETE FROM users RETURNING *) SELECT * FROM gone",
        "SELECT * INTO copy FROM users",
        "CREATE TABLE t (n INTEGER)",
        "DROP TABLE users",
        "EXPLAIN SELECT 1",
        "EXPLAIN ANALYZE SELECT 1",
        "ANALYZE SELECT 1",
        "ANALYZE",
        "PRAGMA table_info(users)",
        "find users",
        "",
    ] {
        client
            .assert_refused(ask("plans", query), ONE_READ_ONLY)
            .await;
    }
    let with = |name: &str, value: Value| {
        let mut arguments = ask("plans", READ);
        arguments[name] = value;
        arguments
    };
    for analyze in [json!(true), json!("true"), json!(1)] {
        client
            .assert_refused(with("analyze", analyze), ESTIMATES_ONLY)
            .await;
    }
    client
        .assert_refused(with("schema", json!("other_db")), "'schema'")
        .await;
    client
        .assert_refused(with("database", json!("other_db")), "Database is not in")
        .await;
    client
        .assert_refused(ask("no-explain", READ), UNSUPPORTED)
        .await;
    client
        .assert_refused(ask("saved-ro", READ), READ_ONLY_CONNECTION)
        .await;
    for id in ["hidden", "no-such-connection"] {
        let message = format!("Connection not found: {id}");
        client.assert_refused(ask(id, READ), &message).await;
    }

    let mut in_schema = ask("schemas", READ);
    in_schema["schema"] = json!("sales");
    let (_, _, calls) = client.ask(in_schema).await;
    assert_eq!(calls, [json!(["explain_query", READ, false, "sales"])]);

    // A driver that can refuse writes is asked to, unless the user opted out.
    let (_, _, calls) = client.ask(ask("protected", READ)).await;
    client.config.mcp_readonly_default = Some(false);
    let protected = [json!([
        "explain_query",
        READ,
        false,
        null,
        "read-only session"
    ])];
    assert_eq!(calls, protected);
    let (_, _, calls) = client.ask(ask("opted-out", READ)).await;
    assert_eq!(calls, [json!(["explain_query", READ, false, null])]);
    // Nobody can opt out of the MCP read-only mode.
    client.config.mcp_readonly_default = Some(true);
    let (_, _, calls) = client.ask(ask("opted-out", READ)).await;
    assert_eq!(calls, protected);

    // Those sessions skip the startup script, which may decide what the plan
    // can see. Without the read-only session the script runs, so a plan is fine.
    for id in ["scripted", "scripted-opted-out"] {
        client.assert_refused(ask(id, READ), STARTUP_SCRIPT).await;
    }
    client.config.mcp_readonly_default = Some(false);
    client
        .assert_refused(ask("scripted", READ), STARTUP_SCRIPT)
        .await;
    let (_, _, calls) = client.ask(ask("scripted-opted-out", READ)).await;
    assert_eq!(calls, [json!(["explain_query", READ, false, null])]);

    // What the database says is passed on, and nothing else is tried.
    let (denied, _, calls) = client.ask(ask("plans", "SELECT * FROM secrets")).await;
    assert_eq!(
        denied.unwrap_err(),
        "EXPLAIN failed: permission denied for table secrets"
    );
    assert_eq!(calls.len(), 1);

    approvals(&mut client, &ask("plans", READ)).await;
    sqlite_plans(&client).await;
}

async fn approvals(client: &mut Client, request: &Value) {
    client.config.mcp_approval_mode = Some("all".into());
    save_settings(json!({}));

    let user = decide("deny", None);
    let (result, audit, calls) = client.ask(request.clone()).await;
    user.await.unwrap();
    assert_eq!(result.unwrap_err(), "Query denied by user");
    assert_eq!(audit.status, "denied");
    assert!(calls.is_empty(), "{calls:?}");

    let user = decide("approve", Some(EDITED));
    let (result, audit, calls) = client.ask(request.clone()).await;
    user.await.unwrap();
    assert!(result.is_ok() && audit.approval_id.is_some());
    assert_eq!(audit.query.as_deref(), Some(EDITED));
    assert_eq!(calls, [json!(["explain_query", EDITED, false, null])]);

    for edited in [
        "DELETE FROM users",
        "SELECT 1; SELECT 2",
        "ANALYZE SELECT 1",
    ] {
        let user = decide("approve", Some(edited));
        client.assert_refused(request.clone(), ONE_READ_ONLY).await;
        user.await.unwrap();
    }

    // The user sees which schema an unqualified table is read from.
    let user = decide_after("approve", None, |pending| {
        assert_eq!(pending.schema.as_deref(), Some("sales"));
    });
    let in_schema = json!({ "connection_id": "schemas", "query": READ, "schema": "sales" });
    let (_, _, calls) = client.ask(in_schema).await;
    user.await.unwrap();
    assert_eq!(calls, [json!(["explain_query", READ, false, "sales"])]);

    // The MCP read-only mode was turned on while the request was waiting.
    let user = decide_after("approve", None, |_| {
        save_settings(json!({ "mcpReadonlyDefault": true }));
    });
    let opted_out = json!({ "connection_id": "opted-out", "query": READ });
    let (_, _, calls) = client.ask(opted_out).await;
    user.await.unwrap();
    assert_eq!(
        calls,
        [json!([
            "explain_query",
            READ,
            false,
            null,
            "read-only session"
        ])]
    );
    save_settings(json!({}));
    let user = decide_after("approve", None, |_| {
        save_settings(json!({ "mcpReadonlyDefault": true }));
    });
    let scripted = json!({ "connection_id": "scripted-opted-out", "query": READ });
    client.assert_refused(scripted, STARTUP_SCRIPT).await;
    user.await.unwrap();
    save_settings(json!({}));

    // The saved connection was changed while the request was waiting.
    let path = paths::get_app_config_dir().join("connections.json");
    let before = std::fs::read_to_string(&path).unwrap();
    let approve_after_edit = |edit: Edit| {
        let mut connections: Vec<Value> = serde_json::from_str(&before).unwrap();
        edit(&mut connections);
        let path = path.clone();
        decide_after("approve", None, move |_| {
            std::fs::write(path, json!(connections).to_string()).unwrap();
        })
    };
    let refused_edits: [(Edit, &str); 6] = [
        // It became read-only, and a writable one listed first took its id as name.
        (
            |connections| {
                let mut other = connections[0].clone();
                connections[0]["params"]["read_only"] = json!(true);
                other["id"] = json!("other");
                connections.insert(0, other);
            },
            READ_ONLY_CONNECTION,
        ),
        (
            |connections| drop(connections.remove(0)),
            "Connection not found: plans",
        ),
        // The plan was approved for the connection as it was.
        (
            |connections| connections[0]["params"]["database"] = json!("other.sqlite"),
            CONNECTION_CHANGED,
        ),
        (
            |connections| connections[0]["params"]["host"] = json!("other.example"),
            CONNECTION_CHANGED,
        ),
        (
            |connections| connections[0]["params"]["username"] = json!("other"),
            CONNECTION_CHANGED,
        ),
        (
            |connections| connections[0]["params"]["mcp_skip_read_only_transaction"] = json!(true),
            CONNECTION_CHANGED,
        ),
    ];
    for (edit, message) in refused_edits {
        let user = approve_after_edit(edit);
        client.assert_refused(request.clone(), message).await;
        user.await.unwrap();
        std::fs::write(&path, &before).unwrap();
    }
    // A new name changes nothing about what is read.
    let user = approve_after_edit(|connections| connections[0]["name"] = json!("renamed"));
    let (plan, _, _) = client.ask(request.clone()).await;
    user.await.unwrap();
    assert!(plan.is_ok(), "{plan:?}");
    std::fs::write(&path, &before).unwrap();

    // The connection was hidden from MCP while the request was waiting.
    save_settings(json!({ "mcpDisabledConnections": ["plans"] }));
    let user = decide("approve", None);
    client
        .assert_refused(request.clone(), "Connection not found: plans")
        .await;
    user.await.unwrap();

    // MCP access was turned off while the request was waiting.
    save_settings(json!({}));
    let user = decide_after("approve", None, |_| {
        save_settings(json!({ "mcpEnabled": false }));
    });
    client
        .assert_refused(request.clone(), "MCP access is disabled")
        .await;
    user.await.unwrap();
    save_settings(json!({}));
    client.config.mcp_approval_mode = None;
}

/// The example of the issue: a function around an indexed column, and a range.
async fn sqlite_plans(client: &Client) {
    let plan = |condition: &'static str| async move {
        let query = format!("SELECT * FROM orders WHERE {condition}");
        let (plan, _, _) = client
            .ask(json!({ "connection_id": "sqlite", "query": query }))
            .await;
        plan.unwrap()["operations"][0]["operation"]
            .as_str()
            .unwrap()
            .to_string()
    };
    let wrapped = plan("date(created) = '2026-01-01'").await;
    assert!(wrapped.starts_with("SCAN"), "{wrapped}");
    let range = plan("created >= '2026-01-01' AND created < '2026-01-02'").await;
    assert!(
        range.starts_with("SEARCH") && range.contains("ix_created"),
        "{range}"
    );
}

async fn run_in_isolated_storage() {
    let fixture = tempfile::tempdir().unwrap();
    let database = fixture.path().join("shop.sqlite");
    let options = sqlx::sqlite::SqliteConnectOptions::new()
        .filename(&database)
        .create_if_missing(true);
    let pool = sqlx::SqlitePool::connect_with(options).await.unwrap();
    for sql in [
        "CREATE TABLE orders (id INTEGER PRIMARY KEY, created TEXT, total REAL)",
        "CREATE INDEX ix_created ON orders (created)",
    ] {
        sqlx::query(sql).execute(&pool).await.unwrap();
    }
    pool.close().await;

    let connections: Vec<Value> = [
        ("plans", "plans", false),
        ("hidden", "plans", false),
        ("saved-ro", "plans", true),
        ("schemas", "schemas", false),
        ("protected", "protected", false),
        ("opted-out", "protected", false),
        ("scripted", "protected", false),
        ("scripted-opted-out", "protected", false),
        ("no-explain", "no-explain", false),
        ("sqlite", "sqlite", false),
    ]
    .into_iter()
    .map(|(id, driver, read_only)| {
        json!({
            "id": id,
            "name": id,
            "params": ConnectionParams {
                driver: driver.to_string(),
                database: DatabaseSelection::Single(database.to_string_lossy().into_owned()),
                read_only,
                mcp_skip_read_only_transaction: id.ends_with("opted-out").then_some(true),
                startup_script: id.starts_with("scripted").then(|| "SET ROLE x".into()),
                ..Default::default()
            }
        })
    })
    .collect();
    std::fs::write(
        fixture.path().join("connections.json"),
        serde_json::to_vec(&connections).unwrap(),
    )
    .unwrap();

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
    .expect("the isolated query plan scenario must finish promptly")
    .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "isolated query plan scenario failed:\n{stdout}\n{}",
        String::from_utf8_lossy(&output.stderr),
    );
}
