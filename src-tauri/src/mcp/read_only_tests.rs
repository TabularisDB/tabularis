//! The read-only policies at the MCP `run_query` tool, against plugins whose
//! language is not SQL.
//!
//! One policy question, three places that ask it: the MCP read-only mode, the
//! approval gate, and a saved connection with read-only mode on. Each test
//! reads what the plugin was asked, because "blocked" has to mean that nothing
//! reached its executor.
//!
//! MCP resolves saved connections from a process-global storage location, so
//! the scenarios run in a child test process pointed at a throwaway one (the
//! way `database_scope_is_enforced_before_driver_access` does).

use super::*;
use crate::application::read_only::WRITE_BLOCKED;
use crate::drivers::driver_trait::SqlDialect;
use crate::models::DatabaseSelection;
use crate::plugins::driver::{test_driver_with_manifest, test_manifest};
use crate::{ai_approval, heartbeat};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const CHILD_ENV: &str = "TABULARIS_MCP_READ_ONLY_POLICY_TEST_CHILD";
const TEST: &str =
    "mcp::read_only_tests::read_only_policies_hold_for_plugins_that_classify_their_own_language";

/// Declares a classifier and the database-enforced read-only execution.
const GUARDED: &str = "test-mcp-guarded-document-store";
/// Declares a classifier and nothing that stops a write.
const CLASSIFIER_ONLY: &str = "test-mcp-classifier-only";
/// Declares nothing new: a SQL plugin as it was before read-only mode existed.
const LEGACY_SQL: &str = "test-mcp-legacy-sql";
const SCOPED_SQL: &str = "test-mcp-scoped-sql";

const READ: &str = "db.users.find({})";
const EDITED_READ: &str = "db.users.find({ active: true })";
const WRITE: &str = "db.users.insertOne({})";
const DDL: &str = "db.users.drop()";
const UNKNOWN: &str = "db.users.aggregate([{ $out: 'copy' }])";
// A SQL read to the host's SQL classifier, and nothing to these plugins.
const LOOKS_LIKE_SQL: &str = "SELECT * FROM users";
const CLASSIFIER_FAILS: &str = "db.classifier.crash()";
const PROTECTION_FAILS: &str = "db.users.find({ protection: 'down' })";

/// Every call a plugin received, as `(method, query)`.
type Calls = Arc<Mutex<Vec<(String, String)>>>;

struct Plugin {
    calls: Calls,
}

impl Plugin {
    fn take(&self) -> Vec<(String, String)> {
        std::mem::take(&mut *self.calls.lock().unwrap())
    }
}

fn methods(calls: &[(String, String)]) -> Vec<&str> {
    calls.iter().map(|(method, _)| method.as_str()).collect()
}

/// Registers a plugin whose queries are not SQL: it classifies them itself.
async fn document_store(id: &str, read_only_queries: bool) -> Plugin {
    let calls = Calls::default();
    let log = calls.clone();
    let mut manifest = test_manifest();
    manifest.id = id.to_string();
    manifest.capabilities.query_classification = true;
    manifest.capabilities.read_only_queries = read_only_queries;
    let driver = test_driver_with_manifest(manifest, move |rpc| {
        assert!(rpc.params["params"].get("mcp_approval_mode").is_none());
        let query = rpc.params["query"].as_str().unwrap_or_default().to_string();
        log.lock()
            .unwrap()
            .push((rpc.method.clone(), query.clone()));
        match rpc.method.as_str() {
            "classify_query" if query.starts_with("db.users.find(") => {
                Ok(json!({ "kind": "select" }))
            }
            "classify_query" => match query.as_str() {
                WRITE => Ok(json!({ "kind": "write" })),
                DDL => Ok(json!({ "kind": "ddl" })),
                CLASSIFIER_FAILS => Err("the classifier crashed".into()),
                _ => Ok(json!({ "kind": "unknown" })),
            },
            "execute_read_only_query" if query == PROTECTION_FAILS => {
                Err("read-only protection is unavailable".into())
            }
            // Both executors answer, so a call that should not have happened
            // shows in the log and not as a failure that reads like a refusal.
            "execute_read_only_query" | "execute_query" => {
                Ok(json!({ "columns": ["name"], "rows": [["alice"]], "affected_rows": 0 }))
            }
            other => Err(format!("unexpected method {other}")),
        }
    });
    crate::drivers::registry::register_driver(driver).await;
    Plugin { calls }
}

/// Registers a SQL plugin without a dedicated protected-query RPC.
async fn sql_plugin(id: &str, readonly: bool) -> Plugin {
    let calls = Calls::default();
    let log = calls.clone();
    let mut manifest = test_manifest();
    manifest.id = id.to_string();
    manifest.capabilities.sql_dialect = Some(SqlDialect::Sqlite);
    manifest.capabilities.readonly = readonly;
    let driver = test_driver_with_manifest(manifest, move |rpc| {
        let query = rpc.params["query"].as_str().unwrap_or_default().to_string();
        log.lock().unwrap().push((rpc.method.clone(), query));
        match rpc.method.as_str() {
            "execute_query" => Ok(json!({ "columns": ["n"], "rows": [[1]], "affected_rows": 0 })),
            other => Err(format!("unexpected method {other}")),
        }
    });
    crate::drivers::registry::register_driver(driver).await;
    Plugin { calls }
}

/// Reports different read-only capabilities for databases on one connection.
async fn database_scoped_plugin() -> Plugin {
    let calls = Calls::default();
    let log = calls.clone();
    let mut manifest = test_manifest();
    manifest.id = SCOPED_SQL.to_string();
    manifest.capabilities.sql_dialect = Some(SqlDialect::Sqlite);
    let driver = test_driver_with_manifest(manifest, move |rpc| {
        let database = rpc.params["params"]["database"].as_str().unwrap();
        log.lock()
            .unwrap()
            .push((rpc.method.clone(), database.to_string()));
        match rpc.method.as_str() {
            "get_connection_metadata" => {
                Ok(json!({"capabilities": {"readonly": database == "archive"}}))
            }
            "execute_query" => Ok(json!({ "columns": ["n"], "rows": [[1]], "affected_rows": 0 })),
            other => Err(format!("unexpected method {other}")),
        }
    })
    .with_connection_metadata(true);
    crate::drivers::registry::register_driver(driver).await;
    Plugin { calls }
}

struct Outcome {
    result: Result<String, JsonRpcError>,
    audit: CallAudit,
    calls: Vec<(String, String)>,
}

impl Outcome {
    fn methods(&self) -> Vec<&str> {
        methods(&self.calls)
    }

    fn error(&self, label: &str) -> &str {
        match &self.result {
            Ok(text) => panic!("{label}: expected an error, got {text}"),
            Err(error) => &error.message,
        }
    }

    fn text(&self, label: &str) -> &str {
        match &self.result {
            Ok(text) => text,
            Err(error) => panic!("{label}: expected a result, got {}", error.message),
        }
    }
}

async fn run_query(config: &AppConfig, plugin: &Plugin, connection: &str, query: &str) -> Outcome {
    run_query_on_database(config, plugin, connection, None, query).await
}

async fn run_query_on_database(
    config: &AppConfig,
    plugin: &Plugin,
    connection: &str,
    database: Option<&str>,
    query: &str,
) -> Outcome {
    plugin.take();
    let args = json!({ "connection_id": connection, "query": query, "database": database });
    let mut audit = CallAudit::for_tool("run_query");
    let result = dispatch_tool(
        "run_query",
        args.as_object(),
        config,
        "read-only-policy-test",
        &mut audit,
    )
    .await
    .map(|value| {
        value["content"][0]["text"]
            .as_str()
            .unwrap_or_default()
            .to_string()
    });
    Outcome {
        result,
        audit,
        calls: plugin.take(),
    }
}

fn app_config(readonly: bool, approval_mode: &str) -> AppConfig {
    AppConfig {
        mcp_readonly_default: Some(readonly),
        mcp_approval_mode: Some(approval_mode.to_string()),
        mcp_approval_timeout_seconds: Some(20),
        mcp_preflight_explain: Some(false),
        // `None` keeps the registry as it is: no reconciliation, no sweep.
        active_external_drivers: None,
        ..Default::default()
    }
}

/// Plays the approval UI: waits for the pending request and decides it,
/// optionally replacing the query, the way the approval dialog lets a user.
fn approver(edited_query: Option<&str>) -> tokio::task::JoinHandle<()> {
    reviewer("approve", edited_query, None)
}

/// Like [`approver`], for either decision, with the preview the reviewer saw
/// and whether it was for a different text.
fn reviewer(
    decision: &'static str,
    edited_query: Option<&str>,
    preview: Option<(&'static str, bool)>,
) -> tokio::task::JoinHandle<()> {
    let edited_query = edited_query.map(str::to_string);
    heartbeat::write_now().unwrap();
    tokio::spawn(async move {
        for _ in 0..200 {
            if let Some(pending) = ai_approval::list_pending().unwrap().into_iter().next() {
                ai_approval::write_decision(&ai_approval::ApprovalDecision {
                    approval_id: pending.id,
                    decided_at: ai_activity::now_iso8601(),
                    decision: decision.to_string(),
                    reason: None,
                    edited_query,
                    preview_sql: preview.map(|(sql, _)| sql.to_string()),
                    preview_stale: preview.map(|(_, stale)| stale),
                })
                .unwrap();
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the query never asked for approval");
    })
}

#[tokio::test]
async fn read_only_policies_hold_for_plugins_that_classify_their_own_language() {
    if std::env::var_os(CHILD_ENV).is_none() {
        run_in_isolated_storage().await;
        return;
    }

    let guarded = document_store(GUARDED, true).await;
    let classifier_only = document_store(CLASSIFIER_ONLY, false).await;
    let legacy = sql_plugin(LEGACY_SQL, false).await;
    let readonly = sql_plugin("intrinsic-ro", true).await;

    mcp_read_only_mode(&guarded).await;
    saved_read_only_connection(&guarded).await;
    connection_approval_overrides(&guarded).await;
    approval_gate_without_an_approver(&guarded, &classifier_only).await;
    approval_edits(&guarded).await;
    approval_preview_audit(&guarded).await;
    legacy_sql_plugins(&legacy).await;
    intrinsically_read_only_connections(&readonly).await;
    readonly_policy_uses_selected_database(&database_scoped_plugin().await).await;

    let mysql = document_store("mysql", true).await;
    for (mcp_read_only, connection, mode, expected) in [
        (true, "mysql-compat", "off", "execute_read_only_query"),
        (false, "mysql-compat-ro", "off", "execute_read_only_query"),
        (false, "mysql-compat", "writes_only", "execute_query"),
        (false, "mysql-compat", "off", "execute_query"),
    ] {
        let config = app_config(mcp_read_only, mode);
        let read = run_query(&config, &mysql, connection, READ).await;
        assert_eq!(
            read.methods(),
            ["classify_query", expected],
            "{connection} {mode}"
        );
        assert!(read.result.is_ok());
        assert!(read.audit.approval_id.is_none());
    }

    let approved = approver(None);
    let config = app_config(false, "writes_only");
    let write = run_query(&config, &mysql, "mysql-compat", WRITE).await;
    approved.await.unwrap();
    assert!(write.audit.approval_id.is_some());
}

/// The MCP read-only mode, on a connection that is itself writable.
async fn mcp_read_only_mode(plugin: &Plugin) {
    let config = app_config(true, "off");

    let read = run_query(&config, plugin, "doc", READ).await;
    assert!(read
        .text("mcp read-only: a classified read")
        .contains("alice"));
    assert_eq!(
        read.methods(),
        ["classify_query", "execute_read_only_query"],
        "a read goes through the protected call, after its verdict"
    );
    assert_eq!(read.calls[1].1, READ);

    for query in [WRITE, DDL, UNKNOWN, LOOKS_LIKE_SQL, CLASSIFIER_FAILS] {
        let blocked = run_query(&config, plugin, "doc", query).await;
        assert!(
            blocked.error(query).contains("read-only mode"),
            "mcp read-only: {query}: {}",
            blocked.error(query)
        );
        assert_eq!(blocked.audit.status, "blocked_readonly", "{query}");
        assert_eq!(blocked.methods(), ["classify_query"], "{query}");
    }

    let failed = run_query(&config, plugin, "doc", PROTECTION_FAILS).await;
    assert!(failed
        .error("mcp read-only: protection down")
        .contains("protection is unavailable"));
    assert_eq!(
        failed.methods(),
        ["classify_query", "execute_read_only_query"],
        "a failed protected call is not retried through execute_query"
    );
}

/// A saved connection with read-only mode on, while the MCP read-only mode is
/// off: the connection's own policy has to hear the plugin's verdict too.
async fn saved_read_only_connection(plugin: &Plugin) {
    let config = app_config(false, "off");

    let read = run_query(&config, plugin, "doc-saved-ro", READ).await;
    assert!(read
        .text("saved read-only: a classified read")
        .contains("alice"));
    assert_eq!(
        read.methods(),
        ["classify_query", "execute_read_only_query"],
        "one verdict serves every gate: the text is classified once"
    );

    for query in [WRITE, DDL, UNKNOWN, LOOKS_LIKE_SQL, CLASSIFIER_FAILS] {
        let blocked = run_query(&config, plugin, "doc-saved-ro", query).await;
        assert_eq!(blocked.error(query), WRITE_BLOCKED, "{query}");
        assert_eq!(blocked.audit.status, "blocked_readonly", "{query}");
        assert_eq!(blocked.methods(), ["classify_query"], "{query}");
    }

    let failed = run_query(&config, plugin, "doc-saved-ro", PROTECTION_FAILS).await;
    assert!(failed
        .error("saved read-only: protection down")
        .contains("protection is unavailable"));
    assert_eq!(
        failed.methods(),
        ["classify_query", "execute_read_only_query"],
        "a failed protected call is not retried through execute_query"
    );

    // The same plugin on a writable connection is untouched by the policy.
    let writable = run_query(&config, plugin, "doc", WRITE).await;
    assert!(writable.text("writable connection").contains("alice"));
    assert_eq!(writable.methods(), ["classify_query", "execute_query"]);
}

async fn connection_approval_overrides(plugin: &Plugin) {
    heartbeat::clear().unwrap();
    let all = app_config(false, "all");
    let off = app_config(false, "off");

    // An override affects only the selected connection.
    let run = run_query(&all, plugin, "doc-off", WRITE).await;
    assert!(run.text("off overrides all").contains("alice"));
    assert_eq!(run.methods(), ["classify_query", "execute_query"]);
    let inherited = run_query(&all, plugin, "doc", WRITE).await;
    assert!(inherited.error("inherits all").contains("not running"));
    assert_eq!(inherited.methods(), ["classify_query"]);

    let held = run_query(&off, plugin, "doc-all", READ).await;
    assert!(held.error("all overrides off").contains("not running"));
    assert_eq!(held.methods(), ["classify_query"]);
    let read = run_query(&all, plugin, "doc-writes", READ).await;
    assert!(read.text("writes_only overrides all").contains("alice"));
    assert_eq!(
        read.methods(),
        ["classify_query", "execute_read_only_query"]
    );
    let held = run_query(&off, plugin, "doc-writes", WRITE).await;
    assert!(held
        .error("writes_only overrides off")
        .contains("not running"));
    assert_eq!(held.methods(), ["classify_query"]);

    for connection in ["doc-saved-ro", "doc-ro-all", "doc-ro-writes", "doc-ro-off"] {
        for config in [&all, &off, &app_config(false, "writes_only")] {
            for query in [WRITE, DDL, UNKNOWN] {
                let blocked = run_query(config, plugin, connection, query).await;
                assert_eq!(blocked.error(connection), WRITE_BLOCKED);
                assert_eq!(blocked.audit.status, "blocked_readonly");
                assert_eq!(blocked.methods(), ["classify_query"]);
            }
        }
    }

    let protected = run_query(&all, plugin, "doc-ro-off", READ).await;
    assert!(protected
        .text("off permits a protected read")
        .contains("alice"));
    assert_eq!(
        protected.methods(),
        ["classify_query", "execute_read_only_query"]
    );

    let blocked = run_query(&app_config(true, "all"), plugin, "doc-off", WRITE).await;
    assert!(blocked
        .error("MCP read-only overrides off")
        .contains("read-only mode"));
    assert_eq!(blocked.methods(), ["classify_query"]);
}

/// The default approval mode with nobody to approve: what is not a trusted
/// read must not run, and what is one needs no approval.
async fn approval_gate_without_an_approver(guarded: &Plugin, classifier_only: &Plugin) {
    heartbeat::clear().unwrap();
    let config = app_config(false, "writes_only");

    let read = run_query(&config, guarded, "doc", READ).await;
    assert!(read.text("approval: a guaranteed read").contains("alice"));
    assert_eq!(
        read.methods(),
        ["classify_query", "execute_read_only_query"],
        "a read the database enforces runs without approval, through that guarantee"
    );

    for query in [WRITE, DDL, UNKNOWN, CLASSIFIER_FAILS] {
        let held = run_query(&config, guarded, "doc", query).await;
        assert!(
            held.error(query).contains("not running"),
            "approval: {query}: {}",
            held.error(query)
        );
        assert_eq!(held.methods(), ["classify_query"], "{query}");
    }

    // A classifier is not an execution guarantee: its `select` still waits.
    let waits = run_query(&config, classifier_only, "classifier-only", READ).await;
    assert!(waits.error("classifier only").contains("not running"));
    assert_eq!(waits.methods(), ["classify_query"]);
}

/// A query the user edits while approving is a different query: it is
/// classified again, and every policy applies to the edited text.
async fn approval_edits(plugin: &Plugin) {
    // Approved as written: classified once, run through the protected call.
    let approved = approver(None);
    let read = run_query(&app_config(false, "all"), plugin, "doc-saved-ro", READ).await;
    approved.await.unwrap();
    assert!(read.text("approved as written").contains("alice"));
    assert_eq!(
        read.methods(),
        ["classify_query", "execute_read_only_query"]
    );

    // Edited into another read: that text is classified and is what runs.
    let approved = approver(Some(EDITED_READ));
    let edited = run_query(&app_config(false, "all"), plugin, "doc-saved-ro", READ).await;
    approved.await.unwrap();
    assert!(edited.text("edited into a read").contains("alice"));
    assert_eq!(
        edited.methods(),
        [
            "classify_query",
            "classify_query",
            "execute_read_only_query"
        ]
    );
    assert_eq!(edited.calls[1].1, EDITED_READ);
    assert_eq!(edited.calls[2].1, EDITED_READ);

    // Edited into a write on a saved read-only connection: refused, unrun.
    for query in [WRITE, DDL, UNKNOWN, CLASSIFIER_FAILS] {
        let approved = approver(Some(query));
        let edited = run_query(&app_config(false, "all"), plugin, "doc-saved-ro", READ).await;
        approved.await.unwrap();
        assert_eq!(
            edited.error(query),
            WRITE_BLOCKED,
            "saved read-only, {query}"
        );
        assert_eq!(
            edited.methods(),
            ["classify_query", "classify_query"],
            "{query}: the edited text is classified and never executed"
        );
        assert_eq!(edited.calls[1].1, query);
    }

    // Edited into a write while the MCP read-only mode is on.
    let approved = approver(Some(WRITE));
    let edited = run_query(&app_config(true, "all"), plugin, "doc", READ).await;
    approved.await.unwrap();
    assert!(
        edited
            .error("mcp read-only edit")
            .contains("read-only mode"),
        "{}",
        edited.error("mcp read-only edit")
    );
    assert_eq!(edited.methods(), ["classify_query", "classify_query"]);
}

/// The audit entry keeps the preview the reviewer saw, whatever they decided.
async fn approval_preview_audit(plugin: &Plugin) {
    const PREVIEW: &str = "SELECT the rows the reviewer saw";
    let config = app_config(false, "writes_only");
    for (decision, preview, status) in [
        ("approve", Some((PREVIEW, false)), "success"),
        ("approve", Some((PREVIEW, true)), "success"),
        ("deny", Some((PREVIEW, true)), "denied"),
        ("approve", None, "success"),
    ] {
        let reviewed = reviewer(decision, None, preview);
        let run = run_query(&config, plugin, "doc", WRITE).await;
        reviewed.await.unwrap();
        assert_eq!(run.audit.status, status, "{decision}");

        ActivityLog::new(&config, "audit-test").write(&run.audit);
        let event = ai_activity::read_events(&ai_activity::EventFilter::default())
            .unwrap()
            .pop()
            .unwrap();
        assert_eq!(event.approval_id, run.audit.approval_id);
        assert!(event.approval_id.is_some());
        assert_eq!(
            event.preview_sql.as_deref(),
            preview.map(|(sql, _)| sql),
            "{decision}"
        );
        assert_eq!(
            event.preview_stale,
            preview.map(|(_, stale)| stale),
            "{decision}"
        );
    }

    let csv = crate::application::generic_exports::generate_ai_activity_csv()
        .await
        .unwrap();
    let rows: Vec<&str> = csv.lines().collect();
    assert!(rows[0].ends_with(",approval_id,preview_sql,preview_stale"));
    assert!(rows[1].ends_with(&format!(",{PREVIEW},false")), "{csv}");
    assert!(rows[3].ends_with(&format!(",{PREVIEW},true")), "{csv}");
    assert!(rows[4].ends_with(",,"), "{csv}");
}

async fn intrinsically_read_only_connections(plugin: &Plugin) {
    heartbeat::clear().unwrap();
    let config = app_config(false, "off");
    for connection in ["intrinsic-all", "intrinsic-writes", "intrinsic-off"] {
        for query in [
            "DELETE FROM items",
            "CREATE TABLE items (id INT)",
            "SELECT 1; SELECT 2",
            "",
        ] {
            let blocked = run_query(&config, plugin, connection, query).await;
            assert_eq!(blocked.audit.status, "blocked_readonly");
            assert!(blocked.audit.approval_id.is_none());
            assert!(blocked.calls.is_empty());
        }
    }

    let approved = approver(Some("DELETE FROM items"));
    let edited = run_query(&config, plugin, "intrinsic-all", "SELECT 1").await;
    approved.await.unwrap();
    assert_eq!(edited.audit.status, "blocked_readonly");
    assert!(edited.audit.approval_id.is_some());
    assert!(edited.calls.is_empty());
}

async fn readonly_policy_uses_selected_database(plugin: &Plugin) {
    let mut config = app_config(false, "off");
    config.mcp_preflight_explain = Some(true);
    heartbeat::write_now().unwrap();

    for connection in ["scoped-all", "scoped-writes", "scoped-off"] {
        let blocked = run_query_on_database(
            &config,
            plugin,
            connection,
            Some("archive"),
            "DELETE FROM items",
        )
        .await;
        assert!(blocked.result.is_err(), "{connection}");
        assert_eq!(blocked.audit.status, "blocked_readonly", "{connection}");
        assert!(blocked.audit.approval_id.is_none(), "{connection}");
        assert_eq!(
            blocked.calls,
            [("get_connection_metadata".into(), "archive".into())],
            "{connection}"
        );
    }

    // The saved selection is still checked before any plugin discovery call.
    let outside =
        run_query_on_database(&config, plugin, "scoped-all", Some("unlisted"), "SELECT 1").await;
    assert_eq!(outside.result.unwrap_err().code, -32602);
    assert!(outside.calls.is_empty());

    config.mcp_preflight_explain = Some(false);
    let approved = approver(None);
    let read =
        run_query_on_database(&config, plugin, "scoped-all", Some("archive"), "SELECT 1").await;
    approved.await.unwrap();
    assert!(read.text("selected read-only database").contains('1'));
    assert!(read.audit.approval_id.is_some());
    assert_eq!(read.calls, [("execute_query".into(), "archive".into())]);

    let approved = approver(Some("DELETE FROM items"));
    let edited =
        run_query_on_database(&config, plugin, "scoped-all", Some("archive"), "SELECT 1").await;
    approved.await.unwrap();
    assert_eq!(edited.audit.status, "blocked_readonly");
    assert!(edited.audit.approval_id.is_some());
    assert!(edited.calls.is_empty());

    // A read-only primary database must not disallow writes to a different,
    // configured database whose own metadata says it is writable.
    let writable = run_query_on_database(
        &config,
        plugin,
        "scoped-off-archive-primary",
        Some("app"),
        "INSERT INTO items VALUES (1)",
    )
    .await;
    assert!(writable.result.is_ok());
    assert!(writable.audit.approval_id.is_none());
    assert_eq!(
        writable.calls,
        [
            ("get_connection_metadata".into(), "app".into()),
            ("execute_query".into(), "app".into()),
        ]
    );
}

/// A plugin that declares none of the new capabilities behaves as it did.
async fn legacy_sql_plugins(plugin: &Plugin) {
    let config = app_config(true, "off");

    let read = run_query(&config, plugin, "legacy-sql", "SELECT 1").await;
    assert!(read.text("legacy sql: read").contains('1'));
    assert_eq!(
        read.methods(),
        ["execute_query"],
        "no classify_query, no protected RPC, and no error for the missing one"
    );

    let write = run_query(&config, plugin, "legacy-sql", "DELETE FROM items").await;
    assert!(write.error("legacy sql: write").contains("read-only mode"));
    assert!(write.calls.is_empty(), "{:?}", write.calls);

    let writable = run_query(
        &app_config(false, "off"),
        plugin,
        "legacy-sql",
        "INSERT INTO items VALUES (1)",
    )
    .await;
    assert!(writable.result.is_ok());
    assert_eq!(writable.methods(), ["execute_query"]);
    // Runs as it always did; the log says why it cannot be undone.
    assert_eq!(
        writable.audit.undo.unwrap().unwrap_err(),
        crate::ai_undo::NoUndo::UnsupportedDriver
    );
}

/// Re-runs this test in a child process whose storage is a fixture holding
/// the saved connections, which MCP reads from the process-global location.
async fn run_in_isolated_storage() {
    let fixture = tempfile::tempdir().unwrap();
    let config_dir = fixture.path().join("config");
    std::fs::create_dir(&config_dir).unwrap();

    use crate::models::McpApprovalMode::{All, Off, WritesOnly};
    let connections: Vec<Value> = [
        ("doc", GUARDED, false, None),
        ("doc-saved-ro", GUARDED, true, None),
        ("classifier-only", CLASSIFIER_ONLY, false, None),
        ("legacy-sql", LEGACY_SQL, false, None),
        ("intrinsic-all", "intrinsic-ro", false, Some(All)),
        ("intrinsic-writes", "intrinsic-ro", false, Some(WritesOnly)),
        ("intrinsic-off", "intrinsic-ro", false, Some(Off)),
        ("scoped-all", SCOPED_SQL, false, Some(All)),
        ("scoped-writes", SCOPED_SQL, false, Some(WritesOnly)),
        ("scoped-off", SCOPED_SQL, false, Some(Off)),
        ("scoped-off-archive-primary", SCOPED_SQL, false, Some(Off)),
        ("doc-all", GUARDED, false, Some(All)),
        ("doc-writes", GUARDED, false, Some(WritesOnly)),
        ("doc-off", GUARDED, false, Some(Off)),
        ("doc-ro-all", GUARDED, true, Some(All)),
        ("doc-ro-writes", GUARDED, true, Some(WritesOnly)),
        ("doc-ro-off", GUARDED, true, Some(Off)),
        ("mysql-compat", "mysql", false, None),
        ("mysql-compat-ro", "mysql", true, None),
    ]
    .into_iter()
    .map(|(id, driver, read_only, mode)| {
        let database = match id {
            "scoped-all" | "scoped-writes" | "scoped-off" => {
                DatabaseSelection::Multiple(vec!["app".into(), "archive".into()])
            }
            "scoped-off-archive-primary" => {
                DatabaseSelection::Multiple(vec!["archive".into(), "app".into()])
            }
            _ => DatabaseSelection::Single("app".into()),
        };
        json!({
            "id": id,
            "name": id,
            "params": ConnectionParams {
                driver: driver.to_string(),
                database,
                read_only,
                mcp_approval_mode: mode.map(Some),
                mcp_skip_read_only_transaction: (driver == "mysql").then_some(true),
                ..Default::default()
            }
        })
    })
    .collect();
    std::fs::write(
        config_dir.join("connections.json"),
        serde_json::to_vec(&connections).unwrap(),
    )
    .unwrap();

    let output = tokio::time::timeout(
        Duration::from_secs(90),
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env(CHILD_ENV, "1")
            .env(crate::storage_location::ENV_VAR, &config_dir)
            .current_dir(&config_dir)
            .kill_on_drop(true)
            .output(),
    )
    .await
    .expect("the isolated read-only policy scenarios must finish promptly")
    .unwrap();
    assert!(
        output.status.success(),
        "isolated read-only policy scenarios failed:\n{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "the child process must execute the scenarios",
    );
}
