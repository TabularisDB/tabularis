use super::super::{execute, AiCommand};
use super::*;
use crate::ai_undo::{blocked_in, UndoInfo};
use crate::application::write_undo::tests::{
    captured, plugin, read, times, Steps, DRIVER, NEW, OLD, UPDATE,
};
use crate::models::ConnectionParams;
use crate::runtime::events::NoopRuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::sync::Arc;

const CONNECTION: &str = "connection-1";
const EVENT: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";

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

struct Fixture {
    _temp: tempfile::TempDir,
    runtime: RuntimeContext,
    state: ApplicationState,
    steps: Steps,
    /// The driver registry is process-wide, and other tests reconcile it.
    _registry: tokio::sync::MutexGuard<'static, ()>,
}

/// A logged, undoable UPDATE of two rows on a saved connection.
async fn fixture<F>(special: F) -> Fixture
where
    F: FnMut(&'static str, usize) -> Option<Result<Value, String>> + Send + 'static,
{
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
    let captured = captured(UPDATE).await;
    let (driver, steps) = plugin(special);
    crate::drivers::registry::register_driver(driver).await;

    let params = ConnectionParams {
        driver: DRIVER.to_string(),
        host: Some("db.example".to_string()),
        port: Some(5432),
        ..Default::default()
    };
    let recovery = Recovery::new(
        CONNECTION.to_string(),
        Server::of(&params, &params),
        captured,
    );
    ai_undo::save_in(&config_dir, EVENT, &recovery).unwrap();
    let write = AiActivityEvent {
        id: EVENT.to_string(),
        session_id: "mcp-session".to_string(),
        timestamp: "2026-12-17T00:00:00Z".to_string(),
        tool: "run_query".to_string(),
        connection_id: Some("Fixture".to_string()),
        connection_name: Some("Fixture".to_string()),
        database: None,
        query: Some(UPDATE.to_string()),
        query_kind: Some("write".to_string()),
        duration_ms: 5,
        status: "success".to_string(),
        rows: Some(0),
        error: None,
        client_hint: None,
        approval_id: Some("approval-1".to_string()),
        preview_sql: None,
        preview_stale: None,
        undo: Some(UndoInfo::available()),
        undo_of: None,
    };
    crate::ai_activity::append_event_in(&config_dir, &write).unwrap();
    let fixture = Fixture {
        _temp: temp,
        runtime,
        state: ApplicationState::default(),
        steps,
        _registry: registry,
    };
    fixture.save_connection("db.example", false);
    fixture
}

/// Answers of a table that still holds what the write left.
fn untouched(step: &str, nth: usize) -> Option<Result<Value, String>> {
    (step == "after").then(|| {
        Ok(if nth == 1 {
            read(&NEW, false)
        } else {
            read(&OLD, true)
        })
    })
}

impl Fixture {
    fn save_connection(&self, host: &str, read_only: bool) {
        std::fs::write(
            self.runtime.paths.connections_file(),
            json!([{
                "id": CONNECTION,
                "name": "Fixture",
                "params": {"driver": DRIVER, "database": "app", "host": host, "port": 5432,
                    "read_only": read_only}
            }])
            .to_string(),
        )
        .unwrap();
    }

    async fn undo(&self, session: Option<Uuid>) -> Result<Value, String> {
        let event_id = EVENT.to_string();
        execute(
            &self.runtime,
            &self.state,
            session,
            AiCommand::UndoWrite { event_id },
        )
        .await
    }

    async fn events(&self) -> Vec<Value> {
        let events = execute(
            &self.runtime,
            &self.state,
            None,
            AiCommand::GetActivity { filter: None },
        )
        .await
        .unwrap();
        events.as_array().unwrap().clone()
    }

    fn blocked(&self) -> Option<NoUndo> {
        blocked_in(self.runtime.paths.config_dir(), EVENT)
    }

    async fn close(self) {
        crate::drivers::registry::unregister_driver(DRIVER).await;
    }
}

#[tokio::test]
async fn an_undo_is_logged_under_the_approval_of_its_write() {
    let fixture = fixture(untouched).await;
    assert_eq!(
        fixture.events().await[0]["undo"],
        json!({"available": true})
    );
    assert_eq!(
        fixture.undo(None).await.unwrap(),
        json!({"status": "undone", "rows": 2})
    );

    let events = fixture.events().await;
    assert_eq!(events.len(), 2);
    assert_eq!(
        events[0]["undo"],
        json!({"available": false, "reason": "undone"})
    );
    let undo = &events[1];
    assert_eq!(undo["tool"], "undo_write");
    assert_eq!(undo["status"], "success");
    assert_eq!(undo["rows"], 2);
    assert_eq!(undo["approvalId"], "approval-1");
    assert_eq!(undo["sessionId"], "mcp-session");
    assert_eq!(undo["undoOf"], EVENT);
    assert_eq!(undo["connectionId"], CONNECTION);
    fixture.close().await;
}

#[tokio::test]
async fn two_windows_cannot_undo_the_same_write() {
    let fixture = fixture(untouched).await;
    let (first, second) = tokio::join!(fixture.undo(None), fixture.undo(None));
    let outcomes = [first.unwrap(), second.unwrap()];
    let undone = outcomes.iter().filter(|o| o["status"] == "undone").count();
    let refused = outcomes.iter().filter(|o| o["status"] == "refused").count();
    assert_eq!((undone, refused), (1, 1), "{outcomes:?}");
    assert_eq!(times(&fixture.steps, "update back"), 1);

    let again = fixture.undo(None).await.unwrap();
    assert_eq!(again, json!({"status": "refused", "reason": "undone"}));
    assert_eq!(times(&fixture.steps, "commit"), 1);
    fixture.close().await;
}

#[tokio::test]
async fn a_conflict_names_the_rows_and_can_be_tried_again() {
    let fixture = fixture(|step, _| (step == "after").then(|| Ok(read(&NEW[..1], false)))).await;
    let outcome = fixture.undo(None).await.unwrap();
    assert_eq!(
        outcome,
        json!({"status": "conflict", "keys": ["id = 2"], "total": 1})
    );
    assert_eq!(fixture.blocked(), None);
    let events = fixture.events().await;
    assert_eq!(events[1]["status"], "error");
    // The log is exported, so it holds no values of the table.
    assert!(!events[1].to_string().contains("id = 2"));
    fixture.close().await;
}

#[tokio::test]
async fn the_databases_message_goes_to_the_dialog_and_not_to_the_log() {
    let fixture = fixture(|step, nth| match step {
        "update back" => Some(Err("invalid input value: \"secret\"".to_string())),
        _ => untouched(step, nth),
    })
    .await;
    let error = fixture.undo(None).await.unwrap_err();
    assert!(error.contains("secret"), "{error}");
    let events = fixture.events().await;
    assert_eq!(
        events[1]["error"],
        "The undo failed and nothing was restored"
    );
    assert_eq!(fixture.blocked(), None);
    fixture.close().await;
}

#[tokio::test]
async fn an_undo_without_a_clear_result_is_not_offered_again() {
    let fixture = fixture(|step, nth| match step {
        "commit" => Some(Err("connection lost".to_string())),
        _ => untouched(step, nth),
    })
    .await;
    let error = fixture.undo(None).await.unwrap_err();
    assert!(error.contains("Check the table"), "{error}");
    assert_eq!(fixture.blocked(), Some(NoUndo::UndoInterrupted));
    assert_eq!(
        fixture.undo(None).await.unwrap(),
        json!({"status": "refused", "reason": "undoInterrupted"})
    );
    fixture.close().await;
}

#[tokio::test]
async fn an_undo_the_database_refused_can_be_tried_again() {
    let fixture = fixture(|step, nth| match step {
        "commit" if nth == 1 => Some(Err("ERROR: could not serialize access".to_string())),
        "after" => Some(Ok(if nth % 2 == 1 {
            read(&NEW, false)
        } else {
            read(&OLD, true)
        })),
        _ => None,
    })
    .await;
    let error = fixture.undo(None).await.unwrap_err();
    assert_eq!(error, "ERROR: could not serialize access");
    assert_eq!(fixture.blocked(), None);
    let outcome = fixture.undo(None).await.unwrap();
    assert_eq!(outcome, json!({"status": "undone", "rows": 2}));
    fixture.close().await;
}

#[tokio::test]
async fn an_undo_follows_the_connection_as_it_is_now() {
    let fixture = fixture(untouched).await;
    fixture.save_connection("db.example", true);
    let error = fixture.undo(None).await.unwrap_err();
    assert!(error.contains("read-only"), "{error}");

    fixture.save_connection("other.example", false);
    assert_eq!(
        fixture.undo(None).await.unwrap(),
        json!({"status": "refused", "reason": "connectionChanged"})
    );

    std::fs::write(fixture.runtime.paths.connections_file(), "[]").unwrap();
    assert!(fixture.undo(None).await.is_err());
    assert_eq!(times(&fixture.steps, "settings"), 0);
    assert_eq!(fixture.blocked(), None);
    fixture.close().await;
}

#[tokio::test]
async fn a_web_session_needs_the_connection_open() {
    let fixture = fixture(untouched).await;
    let session = Uuid::new_v4();
    let error = fixture.undo(Some(session)).await.unwrap_err();
    assert!(error.contains("Open this connection"), "{error}");
    assert_eq!(times(&fixture.steps, "settings"), 0);

    fixture
        .state
        .web_active_connections
        .lock()
        .unwrap()
        .insert(session, HashSet::from([CONNECTION.to_string()]));
    let outcome = fixture.undo(Some(session)).await.unwrap();
    assert_eq!(outcome["status"], "undone");
    fixture.close().await;
}

#[tokio::test]
async fn an_unknown_entry_is_an_error() {
    let fixture = fixture(untouched).await;
    for event_id in ["../connections", "7c9e6679-7425-40de-944b-e07fc1f90ae7"] {
        let command = AiCommand::UndoWrite {
            event_id: event_id.to_string(),
        };
        let outcome = execute(&fixture.runtime, &fixture.state, None, command).await;
        assert!(outcome.is_err(), "{event_id}");
    }
    fixture.close().await;
}
