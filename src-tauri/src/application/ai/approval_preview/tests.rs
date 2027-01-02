use super::super::{execute, AiCommand};
use super::*;
use crate::ai_approval::ApprovalDecision;
use crate::drivers::driver_trait::SqlDialect;
use crate::plugins::driver::{test_driver_with_manifest, test_manifest};
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

const DRIVER: &str = "__test_approval_preview__";
const CONNECTION: &str = "connection-1";
const APPROVAL: &str = "approval-1";
const REQUESTED: &str = "DELETE FROM customers WHERE country = 'FR'";
const EDITED: &str = "DELETE FROM customers WHERE country = 'ES'";
const UNSUPPORTED: &str = "DELETE FROM customers WHERE id IN (SELECT 1)";

struct NoSecrets;

impl RuntimeSecrets for NoSecrets {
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

/// `(database, query)` of every call the plugin got.
type Sent = Arc<Mutex<Vec<(Value, String)>>>;

struct Fixture {
    _temp: tempfile::TempDir,
    runtime: RuntimeContext,
    state: ApplicationState,
    sent: Sent,
    /// The driver registry is process-wide, and other tests reconcile it.
    _registry: tokio::sync::MutexGuard<'static, ()>,
}

/// A saved connection to a PostgreSQL-dialect plugin that answers every
/// preview with one of 13 rows, and a request waiting for approval on it.
async fn fixture() -> Fixture {
    let registry = crate::drivers::registry::REGISTRY_TEST_LOCK.lock().await;
    let temp = tempfile::tempdir().unwrap();
    let config_dir = temp.path().join("config");
    std::fs::create_dir_all(&config_dir).unwrap();
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            config_dir.clone(),
            temp.path().join("data"),
        )),
        Arc::new(NoopRuntimeEvents),
        Arc::new(NoSecrets),
    );

    let sent = Sent::default();
    let log = sent.clone();
    let mut manifest = test_manifest();
    manifest.id = DRIVER.to_string();
    manifest.capabilities.sql_dialect = Some(SqlDialect::Postgres);
    manifest.capabilities.read_only_queries = true;
    crate::drivers::registry::register_driver(test_driver_with_manifest(manifest, move |rpc| {
        assert_eq!(rpc.method, "execute_read_only_query");
        assert!(rpc.params["schema"].is_null());
        let query = rpc.params["query"].as_str().unwrap().to_string();
        log.lock()
            .unwrap()
            .push((rpc.params["params"]["database"].clone(), query.clone()));
        Ok(if query.contains("relkind") {
            json!({"columns": ["a"], "rows": [["r", 0, 0, null, 0]], "affected_rows": 0})
        } else {
            json!({"columns": ["matching_rows", "id"], "rows": [[13, 1]], "affected_rows": 0})
        })
    }))
    .await;
    std::fs::write(
        runtime.paths.connections_file(),
        json!([{
            "id": CONNECTION,
            "name": "Fixture",
            "params": {"driver": DRIVER, "database": "app"}
        }])
        .to_string(),
    )
    .unwrap();

    let fixture = Fixture {
        _temp: temp,
        runtime,
        state: ApplicationState::default(),
        sent,
        _registry: registry,
    };
    fixture.request(APPROVAL, None);
    fixture
}

impl Fixture {
    async fn close(self) {
        crate::drivers::registry::unregister_driver(DRIVER).await;
    }

    fn request(&self, id: &str, database: Option<&str>) {
        crate::ai_approval::write_pending_in(
            self.runtime.paths.config_dir(),
            &PendingApproval {
                id: id.to_string(),
                created_at: "2026-12-17T00:00:00Z".to_string(),
                session_id: "mcp-session".to_string(),
                connection_id: CONNECTION.to_string(),
                connection_name: "Fixture".to_string(),
                database: database.map(str::to_string),
                schema: None,
                query: REQUESTED.to_string(),
                query_kind: "write".to_string(),
                client_hint: None,
                explain_plan: None,
                explain_error: None,
            },
        )
        .unwrap();
    }

    /// A web session with the connection open.
    fn web_session(&self) -> Uuid {
        let session = Uuid::new_v4();
        self.state
            .web_active_connections
            .lock()
            .unwrap()
            .insert(session, HashSet::from([CONNECTION.to_string()]));
        session
    }

    async fn preview(
        &self,
        session: Option<Uuid>,
        approval: &str,
        edited: Option<&str>,
    ) -> Result<Value, String> {
        execute(
            &self.runtime,
            &self.state,
            session,
            AiCommand::PreviewPendingApproval {
                approval_id: approval.to_string(),
                edited_query: edited.map(str::to_string),
            },
        )
        .await
    }

    async fn decide(
        &self,
        session: Option<Uuid>,
        decision: &str,
        edited: Option<&str>,
    ) -> ApprovalDecision {
        execute(
            &self.runtime,
            &self.state,
            session,
            AiCommand::DecidePendingApproval {
                approval_id: APPROVAL.to_string(),
                decision: decision.to_string(),
                reason: None,
                edited_query: edited.map(str::to_string),
            },
        )
        .await
        .unwrap();
        crate::ai_approval::read_decision_in(self.runtime.paths.config_dir(), APPROVAL)
            .unwrap()
            .unwrap()
    }

    fn remembered(&self) -> usize {
        self.state.approval_previews.lock().unwrap().len()
    }
}

#[tokio::test]
async fn previews_the_pending_request_on_its_connection_and_database() {
    let fixture = fixture().await;
    let preview = fixture.preview(None, APPROVAL, None).await.unwrap();
    assert_eq!(preview["matchedRows"], 13);
    assert_eq!(preview["limit"], 10);
    assert_eq!(preview["truncated"], true);
    assert_eq!(preview["sourceSql"], REQUESTED);
    assert_eq!(preview["connectionId"], CONNECTION);
    assert_eq!(preview["result"]["columns"], json!(["id"]));
    assert!(preview["computedAt"].as_str().unwrap().contains('T'));
    assert_eq!(fixture.sent.lock().unwrap()[1].0, "app");

    fixture.request("approval-2", Some("archive"));
    let preview = fixture.preview(None, "approval-2", None).await.unwrap();
    assert_eq!(preview["database"], "archive");
    assert_eq!(fixture.sent.lock().unwrap()[3].0, "archive");
    fixture.close().await;
}

#[tokio::test]
async fn the_decision_carries_the_preview_the_reviewer_saw() {
    for decision in ["approve", "deny"] {
        let fixture = fixture().await;
        let preview = fixture.preview(None, APPROVAL, None).await.unwrap();
        let decided = fixture.decide(None, decision, None).await;
        assert_eq!(
            decided.preview_sql.as_deref(),
            preview["previewSql"].as_str(),
            "{decision}"
        );
        assert_eq!(decided.preview_stale, Some(false), "{decision}");
        assert_eq!(fixture.remembered(), 0);
        fixture.close().await;
    }
}

#[tokio::test]
async fn approving_an_edit_without_a_refresh_marks_the_preview_stale() {
    let fixture = fixture().await;
    let preview = fixture.preview(None, APPROVAL, None).await.unwrap();
    let decided = fixture.decide(None, "approve", Some(EDITED)).await;
    assert_eq!(
        decided.preview_sql.as_deref(),
        preview["previewSql"].as_str()
    );
    assert_eq!(decided.preview_stale, Some(true));
    fixture.close().await;
}

#[tokio::test]
async fn approving_the_edit_that_was_previewed_is_not_stale() {
    let fixture = fixture().await;
    fixture.preview(None, APPROVAL, None).await.unwrap();
    let refreshed = fixture.preview(None, APPROVAL, Some(EDITED)).await.unwrap();
    assert_eq!(refreshed["sourceSql"], EDITED);
    // The MCP process trims the edit before it runs it.
    let decided = fixture
        .decide(None, "approve", Some(&format!("{EDITED}\n")))
        .await;
    assert!(decided.preview_sql.unwrap().contains("'ES'"));
    assert_eq!(decided.preview_stale, Some(false));
    fixture.close().await;
}

/// A denied request keeps its requested text in the audit log.
#[tokio::test]
async fn denying_after_previewing_an_edit_marks_the_preview_stale() {
    let fixture = fixture().await;
    fixture.preview(None, APPROVAL, Some(EDITED)).await.unwrap();
    let decided = fixture.decide(None, "deny", None).await;
    assert_eq!(decided.preview_stale, Some(true));
    fixture.close().await;
}

#[tokio::test]
async fn a_failed_refresh_keeps_the_last_completed_preview() {
    let fixture = fixture().await;
    let preview = fixture.preview(None, APPROVAL, None).await.unwrap();
    let error = fixture
        .preview(None, APPROVAL, Some(UNSUPPORTED))
        .await
        .unwrap_err();
    assert_eq!(error, "Preview does not support subqueries.");
    let decided = fixture.decide(None, "approve", Some(UNSUPPORTED)).await;
    assert_eq!(
        decided.preview_sql.as_deref(),
        preview["previewSql"].as_str()
    );
    assert_eq!(decided.preview_stale, Some(true));
    fixture.close().await;
}

#[tokio::test]
async fn a_decision_without_a_completed_preview_has_no_preview_fields() {
    let fixture = fixture().await;
    fixture
        .preview(None, APPROVAL, Some(UNSUPPORTED))
        .await
        .unwrap_err();
    fixture.decide(None, "approve", None).await;
    let written = std::fs::read_to_string(
        fixture
            .runtime
            .paths
            .config_dir()
            .join("pending_approvals/approval-1.decision.json"),
    )
    .unwrap();
    assert!(!written.contains("preview"), "{written}");
    fixture.close().await;
}

#[tokio::test]
async fn only_the_session_that_owns_the_approval_gets_a_preview() {
    let fixture = fixture().await;
    let (owner, other) = (fixture.web_session(), fixture.web_session());
    let stranger = Uuid::new_v4();

    let error = fixture
        .preview(Some(stranger), APPROVAL, None)
        .await
        .unwrap_err();
    assert!(error.contains("another authorized session"), "{error}");
    fixture.preview(Some(owner), APPROVAL, None).await.unwrap();
    let sent = fixture.sent.lock().unwrap().len();
    let error = fixture
        .preview(Some(other), APPROVAL, None)
        .await
        .unwrap_err();
    assert!(error.contains("another authorized session"), "{error}");
    assert_eq!(fixture.sent.lock().unwrap().len(), sent, "nothing was read");
    fixture.close().await;
}

#[tokio::test]
async fn a_new_owner_does_not_inherit_the_previous_preview() {
    let fixture = fixture().await;
    let (first, second) = (fixture.web_session(), fixture.web_session());
    fixture.preview(Some(first), APPROVAL, None).await.unwrap();
    fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .remove(&first);
    let decided = fixture.decide(Some(second), "approve", None).await;
    assert_eq!((decided.preview_sql, decided.preview_stale), (None, None));
    fixture.close().await;
}

#[tokio::test]
async fn a_preview_that_ends_after_the_decision_is_not_kept() {
    let fixture = fixture().await;
    fixture.decide(None, "approve", None).await;
    // The pending file stays until the MCP process has read the decision.
    let late = || CompletedPreview {
        session_id: None,
        source_sql: REQUESTED.to_string(),
        preview_sql: "SELECT 1".to_string(),
    };
    remember(&fixture.runtime, &fixture.state, APPROVAL, late());
    assert_eq!(fixture.remembered(), 0);
    fixture.close().await;
}

#[tokio::test]
async fn previews_of_requests_that_timed_out_are_dropped() {
    let fixture = fixture().await;
    fixture.preview(None, APPROVAL, None).await.unwrap();
    fixture.request("approval-2", None);
    let pending = fixture
        .runtime
        .paths
        .config_dir()
        .join("pending_approvals/approval-1.pending.json");
    std::fs::remove_file(pending).unwrap();
    fixture.preview(None, "approval-2", None).await.unwrap();
    let kept: Vec<String> = {
        let previews = fixture.state.approval_previews.lock().unwrap();
        previews.keys().cloned().collect()
    };
    assert_eq!(kept, ["approval-2"]);
    fixture.close().await;
}
