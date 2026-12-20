use super::*;
use crate::runtime::events::RuntimeEvents;
use crate::runtime::paths::FixedRuntimePaths;
use crate::runtime::secrets::RuntimeSecrets;
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct RecordingEvents {
    values: Mutex<Vec<(String, Value)>>,
}

impl RuntimeEvents for RecordingEvents {
    fn emit(&self, event: &str, payload: Value) -> Result<(), String> {
        self.values
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .push((event.to_string(), payload));
        Ok(())
    }
}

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

#[tokio::test]
async fn shares_state_through_the_config_folder_and_announces_changes() {
    let temp = tempfile::tempdir().unwrap();
    let events = Arc::new(RecordingEvents::default());
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().join("data"),
        )),
        events.clone(),
        Arc::new(NoSecrets),
    );

    execute(
        &runtime,
        UiStateCommand::Set {
            key: "tabularis_last_seen_version".into(),
            value: json!("0.25.0"),
            expected: None,
        },
    )
    .await
    .unwrap();
    let all = execute(&runtime, UiStateCommand::Get { keys: None })
        .await
        .unwrap();
    assert_eq!(all, json!({ "tabularis_last_seen_version": "0.25.0" }));
    assert!(temp.path().join(crate::ui_state::DATABASE_FILE).exists());

    execute(
        &runtime,
        UiStateCommand::Delete {
            key: "tabularis_last_seen_version".into(),
        },
    )
    .await
    .unwrap();
    // Deleting a missing key is not announced.
    execute(
        &runtime,
        UiStateCommand::Delete {
            key: "tabularis_last_seen_version".into(),
        },
    )
    .await
    .unwrap();

    let emitted = events.values.lock().unwrap().clone();
    assert_eq!(
        emitted,
        vec![
            (
                UI_STATE_CHANGED_EVENT.to_string(),
                json!({ "key": "tabularis_last_seen_version", "value": "0.25.0" })
            ),
            (
                UI_STATE_CHANGED_EVENT.to_string(),
                json!({ "key": "tabularis_last_seen_version", "value": null })
            ),
        ]
    );
    crate::ui_state::close(&crate::ui_state::database_path(temp.path())).await;
}

#[tokio::test]
async fn conditional_writes_report_their_outcome_and_announce_only_applied_ones() {
    let temp = tempfile::tempdir().unwrap();
    let events = Arc::new(RecordingEvents::default());
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().join("data"),
        )),
        events.clone(),
        Arc::new(NoSecrets),
    );
    let set = |value: Value, expected: Value| UiStateCommand::Set {
        key: "tabularis:filter-presets".into(),
        value,
        expected: Some(UiStateExpectation { value: expected }),
    };

    let applied = execute(&runtime, set(json!({"a": 1}), Value::Null))
        .await
        .unwrap();
    assert_eq!(applied, json!({ "applied": true }));
    let conflict = execute(&runtime, set(json!({"b": 2}), json!({})))
        .await
        .unwrap();
    assert_eq!(conflict, json!({ "applied": false, "current": {"a": 1} }));

    let emitted = events.values.lock().unwrap().clone();
    assert_eq!(
        emitted,
        vec![(
            UI_STATE_CHANGED_EVENT.to_string(),
            json!({ "key": "tabularis:filter-presets", "value": {"a": 1} })
        )]
    );
    crate::ui_state::close(&crate::ui_state::database_path(temp.path())).await;
}

/// The web RPC deadline drops a request future wherever it is waiting. A
/// conditional write dropped between `BEGIN IMMEDIATE` and sqlx's rollback guard
/// used to leave its pooled connection inside a write transaction, so later
/// writes failed as busy. Whatever the moment of cancellation, the write must
/// finish or roll back, and the store must stay writable.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conditional_writes_survive_cancelled_requests() {
    let temp = tempfile::tempdir().unwrap();
    let events = Arc::new(RecordingEvents::default());
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().join("data"),
        )),
        events.clone(),
        Arc::new(NoSecrets),
    );
    let key = "tabularis:filter-presets";
    let read = |runtime: RuntimeContext| async move {
        let entries = execute(
            &runtime,
            UiStateCommand::Get {
                keys: Some(vec![key.into()]),
            },
        )
        .await
        .unwrap();
        entries.get(key).cloned().unwrap_or(Value::Null)
    };

    for round in 0..200u64 {
        let expected = read(runtime.clone()).await;
        let command = UiStateCommand::Set {
            key: key.into(),
            value: json!({ "round": round }),
            expected: Some(UiStateExpectation { value: expected }),
        };
        let delay = std::time::Duration::from_micros(round * 5);
        let _ = tokio::time::timeout(delay, execute(&runtime, command)).await;

        // A cancelled request may still be finishing in the background. Wait
        // for it with a bounded number of quick retries rather than a sleep.
        let mut outcome = Value::Null;
        for _ in 0..200 {
            let current = read(runtime.clone()).await;
            let command = UiStateCommand::Set {
                key: key.into(),
                value: json!({ "round": round, "after": true }),
                expected: Some(UiStateExpectation { value: current }),
            };
            match tokio::time::timeout(
                std::time::Duration::from_secs(2),
                execute(&runtime, command),
            )
            .await
            {
                Ok(Ok(result)) if result == json!({ "applied": true }) => {
                    outcome = result;
                    break;
                }
                Ok(Ok(_conflict)) => tokio::task::yield_now().await,
                Ok(Err(error)) => panic!("round {round}: write after cancellation failed: {error}"),
                Err(_) => panic!("round {round}: write after cancellation hung"),
            }
        }
        assert_eq!(outcome, json!({ "applied": true }), "round {round}");
        assert_eq!(
            read(runtime.clone()).await,
            json!({ "round": round, "after": true })
        );
    }
    crate::ui_state::close(&crate::ui_state::database_path(temp.path())).await;
}

/// A conditional write whose request is dropped once it has started still
/// commits and is announced: the caller timing out must not decide whether the
/// transaction finishes, nor hide a committed change from other windows.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_cancelled_conditional_write_still_finishes_and_is_announced() {
    let temp = tempfile::tempdir().unwrap();
    let events = Arc::new(RecordingEvents::default());
    let runtime = RuntimeContext::new(
        Arc::new(FixedRuntimePaths::new(
            temp.path().to_path_buf(),
            temp.path().join("data"),
        )),
        events.clone(),
        Arc::new(NoSecrets),
    );
    let key = "tabularis:filter-presets";
    let command = UiStateCommand::Set {
        key: key.into(),
        value: json!({ "kept": true }),
        expected: Some(UiStateExpectation { value: Value::Null }),
    };

    // A zero deadline polls the request once and then drops it.
    let cancelled =
        tokio::time::timeout(std::time::Duration::ZERO, execute(&runtime, command)).await;
    assert!(
        cancelled.is_err(),
        "the request should still have been running"
    );

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let entries = execute(
            &runtime,
            UiStateCommand::Get {
                keys: Some(vec![key.into()]),
            },
        )
        .await
        .unwrap();
        let announced = !events.values.lock().unwrap().is_empty();
        if entries.get(key) == Some(&json!({ "kept": true })) && announced {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the cancelled write never finished: {entries} announced={announced}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(1)).await;
    }
    assert_eq!(
        events.values.lock().unwrap().clone(),
        vec![(
            UI_STATE_CHANGED_EVENT.to_string(),
            json!({ "key": key, "value": { "kept": true } })
        )]
    );
    crate::ui_state::close(&crate::ui_state::database_path(temp.path())).await;
}
