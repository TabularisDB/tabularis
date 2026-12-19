//! Shared UI state commands (see [`crate::ui_state`]).

use crate::application::access_control::AuthenticatedPrincipal;
use crate::runtime::RuntimeContext;
use crate::ui_state::CompareAndSetOutcome;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

/// Event emitted after a key changes so other windows and browser sessions
/// can apply the new value without reloading.
pub const UI_STATE_CHANGED_EVENT: &str = "ui-state://changed";

/// The value a conditional `set_ui_state` expects to replace. Wrapped so that
/// `{"value": null}` ("the key has no value") stays distinct from leaving the
/// expectation out, which a bare optional `null` could not express.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UiStateExpectation {
    pub value: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub enum UiStateCommand {
    Get {
        keys: Option<Vec<String>>,
    },
    /// Without `expected`, replaces the value and returns `null`. With it, writes
    /// only if the stored value matches and returns `{"applied": true}`, or
    /// `{"applied": false, "current": <stored value or null>}` on a conflict.
    Set {
        key: String,
        value: Value,
        expected: Option<UiStateExpectation>,
    },
    Delete {
        key: String,
    },
}

pub async fn execute(runtime: &RuntimeContext, command: UiStateCommand) -> Result<Value, String> {
    execute_in(runtime, runtime.paths.config_dir(), None, command).await
}

pub async fn execute_in(
    runtime: &RuntimeContext,
    config_dir: &Path,
    target_principal: Option<AuthenticatedPrincipal>,
    command: UiStateCommand,
) -> Result<Value, String> {
    std::fs::create_dir_all(config_dir)
        .map_err(|error| format!("Failed to prepare UI state directory: {error}"))?;
    let database = crate::ui_state::database_path(config_dir);
    match command {
        UiStateCommand::Get { keys } => Ok(Value::Object(
            crate::ui_state::get_entries(&database, keys.as_deref()).await?,
        )),
        UiStateCommand::Set {
            key,
            value,
            expected: None,
        } => {
            crate::ui_state::set_entry(&database, &key, &value).await?;
            notify(runtime, target_principal.as_ref(), &key, value);
            Ok(Value::Null)
        }
        UiStateCommand::Set {
            key,
            value,
            expected: Some(expected),
        } => {
            // Runs on its own task so that dropping this future (the web RPC
            // deadline does) cannot stop it between `BEGIN IMMEDIATE` and sqlx's
            // rollback guard, which would return the pooled connection with a
            // write transaction still open. The caller may stop waiting; the
            // write still commits or rolls back, and a committed one is announced.
            let runtime = runtime.clone();
            tokio::spawn(async move {
                match crate::ui_state::compare_and_set_entry(
                    &database,
                    &key,
                    &value,
                    &expected.value,
                )
                .await?
                {
                    CompareAndSetOutcome::Applied => {
                        notify(&runtime, target_principal.as_ref(), &key, value);
                        Ok(json!({ "applied": true }))
                    }
                    CompareAndSetOutcome::Conflict { current } => {
                        Ok(json!({ "applied": false, "current": current }))
                    }
                }
            })
            .await
            .map_err(|error| format!("The UI state write stopped unexpectedly: {error}"))?
        }
        UiStateCommand::Delete { key } => {
            if crate::ui_state::delete_entry(&database, &key).await? {
                notify(runtime, target_principal.as_ref(), &key, Value::Null);
            }
            Ok(Value::Null)
        }
    }
}

fn notify(
    runtime: &RuntimeContext,
    target_principal: Option<&AuthenticatedPrincipal>,
    key: &str,
    value: Value,
) {
    let payload = json!({ "key": key, "value": value });
    let outcome = match target_principal {
        Some(principal) => {
            runtime
                .events
                .emit_to_principal(principal, UI_STATE_CHANGED_EVENT, payload)
        }
        None => runtime.events.emit(UI_STATE_CHANGED_EVENT, payload),
    };
    if let Err(error) = outcome {
        log::warn!("UI state {key} saved but change delivery failed: {error}");
    }
}

#[cfg(test)]
#[path = "ui_state_tests.rs"]
mod tests;
